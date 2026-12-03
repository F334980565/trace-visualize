import {readFile} from "node:fs/promises";
import {createServer as createHttpServer} from "node:http";
import {extname, isAbsolute, relative, resolve, sep} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {ApiError, queryApi} from "./src/api.mjs";
import {loadArchives} from "./src/archive-replay.mjs";

const publicDirectory = fileURLToPath(new URL("./public/", import.meta.url));
const demoDataModule = fileURLToPath(new URL("./src/demo-data.mjs", import.meta.url));
const sharedSources = {
  "/src/demo-data.mjs": demoDataModule,
  "/src/ci-model.mjs": fileURLToPath(new URL("./src/ci-model.mjs", import.meta.url)),
  "/src/ci-model.json": fileURLToPath(new URL("./src/ci-model.json", import.meta.url)),
};
const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};
const jsonType = contentTypes[".json"];

function send(response, method, status, contentType, body) {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(method === "HEAD" ? undefined : body);
}

function sendJson(response, method, status, data) {
  return send(response, method, status, jsonType, JSON.stringify(data));
}

function sendError(response, method, status, code, error, parameter) {
  return sendJson(response, method, status, {code, error, parameter});
}

async function handleFile(response, method, pathname) {
  const shared = Object.hasOwn(sharedSources, pathname);
  const path = shared ? sharedSources[pathname]
    : resolve(publicDirectory, "." + (pathname === "/" ? "/index.html" : pathname));
  const fromPublic = relative(publicDirectory, path);
  if (!shared && (!fromPublic || fromPublic === ".." || fromPublic.startsWith(".." + sep) || isAbsolute(fromPublic))) {
    return send(response, method, 404, "text/plain; charset=utf-8", "Not found.\n");
  }
  try {
    const body = await readFile(path);
    send(response, method, 200, contentTypes[extname(path)] ?? "application/octet-stream", body);
  } catch (error) {
    if (["ENOENT", "EISDIR", "ENOTDIR"].includes(error.code)) {
      return send(response, method, 404, "text/plain; charset=utf-8", "Not found.\n");
    }
    throw error;
  }
}

export function createServer() {
  return createHttpServer(async (request, response) => {
    const {method} = request;
    if (method !== "GET" && method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      return sendError(response, method, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
    }

    let url;
    let path;
    try {
      url = new URL(request.url, "http://localhost");
      path = url.pathname.split("/").slice(1).map(decodeURIComponent);
      // URLSearchParams tolerates malformed percent encoding by design.
      decodeURI(url.search);
    } catch {
      return sendError(response, method, 400, "INVALID_URL", "Malformed request URL.");
    }

    if (path.some((segment) => segment.includes("\0") || segment.includes("\\"))) {
      return sendError(response, method, 400, "INVALID_URL", "Malformed request URL.");
    }
    try {
      if (path[0] === "api") {
        const data = queryApi(path, url.searchParams);
        return sendJson(response, method, 200, data);
      }
      await handleFile(response, method, "/" + path.join("/"));
    } catch (error) {
      if (error instanceof ApiError) {
        return sendError(response, method, error.status, error.code, error.message, error.parameter);
      }
      console.error(error);
      return sendError(response, method, 500, "INTERNAL_ERROR", "Internal server error.");
    }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const port = process.env.PORT === undefined ? 4173 : Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    console.error("PORT must be an integer from 0 to 65535.");
    process.exitCode = 1;
  } else {
    const archiveDirectory = process.env.TRACE_ARCHIVE_DIR ??
      fileURLToPath(new URL("./.local/archives/", import.meta.url));
    const archives = loadArchives(archiveDirectory);
    const server = createServer();
    server.listen(port, "127.0.0.1", () => {
      console.log("CI demo: http://127.0.0.1:" + server.address().port);
      if (archives) console.log(`Loaded ${archives} local pipeline archives.`);
    });
  }
}
