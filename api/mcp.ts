import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { DataRow } from "@svajna/core";

function parseInlineDataset(
  content: string,
  parseCsv: (text: string) => DataRow[],
): { format: "csv" | "json"; rows: DataRow[] } {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error("Dataset content must not be empty.");
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    if (!rows.every((row) => row !== null && typeof row === "object" && !Array.isArray(row))) {
      throw new Error("JSON must be an object or an array of objects.");
    }
    return { format: "json", rows: rows as DataRow[] };
  }
  return { format: "csv", rows: parseCsv(trimmed) };
}

function textResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function errorResult(error: unknown) {
  return {
    content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

async function createRemoteMcpServer() {
  const [{ McpServer }, core] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"),
    import("@svajna/core"),
  ]);

  const {
    calculateCorrelation,
    calculateRegressionMetrics,
    detectDataDrift,
    parseCsv,
    profileDataset,
    trainSimpleLinearRegression,
  } = core;

  const server = new McpServer({
    name: "svajna",
    version: "0.1.0",
  });

  server.registerResource(
    "capabilities",
    "svajna://capabilities",
    {
      description: "SVAJNA Remote MCP capabilities for Claude web and desktop clients.",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "svajna://capabilities",
          mimeType: "application/json",
          text: JSON.stringify(
            {
              name: "SVAJNA",
              mode: "remote-streamable-http",
              tools: [
                "profile_dataset",
                "analyze_statistics",
                "train_linear_regression",
                "detect_drift",
              ],
              supportedFormats: ["csv", "json"],
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerTool(
    "profile_dataset",
    {
      title: "Profile CSV or JSON dataset",
      description:
        "Deterministically profile an inline CSV or JSON dataset: infers schema, missing values, duplicates, quality score, and findings.",
      inputSchema: {
        content: z.string().describe("Raw CSV text or JSON array string of the dataset."),
        name: z.string().optional().describe("Optional dataset name (e.g. sales.csv)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ content, name }) => {
      try {
        const parsed = parseInlineDataset(content, parseCsv);
        const profile = profileDataset(name || `inline.${parsed.format}`, parsed.format, parsed.rows);
        return textResult(profile);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "analyze_statistics",
    {
      title: "Compute descriptive statistics & correlations",
      description:
        "Compute deterministic numeric column statistics and pairwise Pearson correlations for an inline CSV or JSON dataset.",
      inputSchema: {
        content: z.string().describe("Raw CSV text or JSON array string of the dataset."),
        name: z.string().optional().describe("Optional dataset name."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ content, name }) => {
      try {
        const parsed = parseInlineDataset(content, parseCsv);
        const profile = profileDataset(name || `inline.${parsed.format}`, parsed.format, parsed.rows);
        const numericCols = profile.columns.filter((c) => c.kind === "number").map((c) => c.name);
        const correlations: Array<{ colA: string; colB: string; r: number }> = [];
        for (let i = 0; i < numericCols.length; i += 1) {
          for (let j = i + 1; j < numericCols.length; j += 1) {
            const colA = numericCols[i]!;
            const colB = numericCols[j]!;
            const corr = calculateCorrelation(parsed.rows, colA, colB);
            if (Number.isFinite(corr.pearsonR)) {
              correlations.push({
                colA,
                colB,
                r: Number(corr.pearsonR.toFixed(4)),
              });
            }
          }
        }
        return textResult({
          rowCount: profile.rowCount,
          qualityScore: profile.quality.score,
          columns: profile.columns,
          correlations,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "train_linear_regression",
    {
      title: "Train OLS linear regression model",
      description:
        "Train a deterministic Ordinary Least Squares linear regression model on an inline CSV or JSON dataset and return slope, intercept, R2, RMSE, and MAE.",
      inputSchema: {
        content: z.string().describe("Raw CSV text or JSON array string of the dataset."),
        featureColumn: z.string().describe("Numeric predictor column name (X)."),
        targetColumn: z.string().describe("Numeric target column name (Y)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ content, featureColumn, targetColumn }) => {
      try {
        const parsed = parseInlineDataset(content, parseCsv);
        const model = trainSimpleLinearRegression(parsed.rows, featureColumn, targetColumn);
        const pairs = parsed.rows
          .map((r) => ({ x: Number(r[featureColumn]), y: Number(r[targetColumn]) }))
          .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
        const actual = pairs.map((p) => p.y);
        const predicted = pairs.map((p) => model.predict(p.x));
        const metrics = calculateRegressionMetrics(actual, predicted);
        return textResult({
          featureColumn,
          targetColumn,
          sampleCount: pairs.length,
          slope: model.slope,
          intercept: model.intercept,
          metrics,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "detect_drift",
    {
      title: "Detect statistical data drift",
      description:
        "Compare baseline and current CSV/JSON datasets to detect statistical mean drift in a numeric column.",
      inputSchema: {
        baseline: z.string().describe("Baseline CSV or JSON dataset string."),
        current: z.string().describe("Current CSV or JSON dataset string."),
        column: z.string().describe("Numeric column name to compare."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ baseline, current, column }) => {
      try {
        const base = parseInlineDataset(baseline, parseCsv);
        const curr = parseInlineDataset(current, parseCsv);
        return textResult(detectDataDrift(base.rows, curr.rows, column));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

type VercelReq = IncomingMessage & { method?: string; body?: unknown; headers: Record<string, string | string[] | undefined> };
type VercelRes = ServerResponse & { status?: (code: number) => VercelRes; json?: (body: unknown) => void };

export default async function handler(req: VercelReq, res: VercelRes) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, Authorization");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const accept = String(req.headers["accept"] || "");
  if (req.method === "GET" && !accept.includes("text/event-stream")) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        name: "svajna",
        version: "0.1.0",
        transport: "streamable-http",
        status: "ready",
        tools: ["profile_dataset", "analyze_statistics", "train_linear_regression", "detect_drift"],
      }),
    );
    return;
  }

  const [{ StreamableHTTPServerTransport }, server] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    createRemoteMcpServer(),
  ]);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal MCP server error",
          },
          id: null,
        }),
      );
    }
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
