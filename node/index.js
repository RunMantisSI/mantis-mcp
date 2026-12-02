#!/usr/bin/env node
import { Transform } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MantisClient, MantisError } from './client.js';
import { registerTools } from './tools.js';

// A reference can contain 32 MiB of media encoded in base64.
const maxFrameBytes = 45 * 1024 * 1024;

// Feed complete lines to the SDK so it never recopies a large reference
// for every small chunk that arrives on stdin.
class MessageLines extends Transform {
  parts = [];
  bytes = 0;

  _transform(chunk, encoding, done) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline + 1;
      const part = chunk.subarray(start, end);
      this.bytes += part.length;
      if (this.bytes > maxFrameBytes || this.parts.length >= 65_536) {
        done(new MantisError('tool_input_too_large'));
        return;
      }
      this.parts.push(part);
      if (newline >= 0) {
        this.push(this.parts.length === 1 ? part : Buffer.concat(this.parts, this.bytes));
        this.parts = [];
        this.bytes = 0;
      }
      start = end;
    }
    done();
  }
}

async function main() {
  const client = MantisClient.fromEnv();
  const server = new McpServer({ name: 'Mantis', title: 'Mantis Studio', version: '1.0.1' });
  registerTools(server, client);
  const lines = new MessageLines();
  const transport = new StdioServerTransport(lines, process.stdout, { maxBufferSize: maxFrameBytes });
  let closing = false;
  function stop(failed = false) {
    if (failed) process.exitCode = 1;
    if (closing) return;
    closing = true;
    process.stdin.unpipe(lines);
    process.stdin.pause();
    lines.destroy();
    void server.close().catch(() => { process.exitCode = 1; });
  }
  process.stdout.on('error', () => stop(true));
  process.stdout.once('close', () => stop());
  process.stdin.on('error', () => stop(true));
  process.stdin.once('close', () => stop());
  lines.once('end', () => stop(lines.bytes !== 0));
  lines.on('error', () => stop(true));
  await server.connect(transport);
  process.stdin.pipe(lines);
}

main().catch(error => {
  const safe = error instanceof MantisError ? error : new MantisError('studio_request_unavailable');
  process.stderr.write(safe.message + '\n');
  process.exitCode = 1;
});
