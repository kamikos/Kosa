import { z } from 'zod';
import Docker from 'dockerode';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { McpServer, loadKosaContext, runStdio, textResult, errorResult } from './server-helpers.js';

async function runCompose(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn('docker', ['compose', ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
}

export function createDockerServer(): McpServer {
  const ctx = loadKosaContext();
  const docker = new Docker();
  const server = new McpServer({ name: 'kosa-docker', version: '0.1.0' });

  function serviceConfig(service: string) {
    const svc = ctx.config.services.find((s) => s.name === service);
    if (!svc) throw new Error(`unknown service: ${service}`);
    return svc;
  }

  server.tool(
    'docker.ps',
    'List running docker containers.',
    {},
    async () => {
      try {
        const containers = await docker.listContainers({ all: false });
        return textResult(
          containers.map((c) => ({
            id: c.Id.slice(0, 12),
            image: c.Image,
            status: c.Status,
            names: c.Names,
            ports: c.Ports,
          })),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'docker.compose_up',
    'Run `docker compose up -d` for a service repo.',
    { service: z.string() },
    async ({ service }) => {
      try {
        const svc = serviceConfig(service);
        const r = await runCompose(resolve(svc.repo), ['up', '-d', svc.compose]);
        return textResult({ service, exitCode: r.code, stdout: r.stdout.slice(-2000), stderr: r.stderr.slice(-2000) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'docker.compose_restart',
    'Restart a service via docker compose restart.',
    { service: z.string() },
    async ({ service }) => {
      try {
        const svc = serviceConfig(service);
        const r = await runCompose(resolve(svc.repo), ['restart', svc.compose]);
        return textResult({ service, exitCode: r.code, stderr: r.stderr.slice(-2000) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'docker.healthcheck',
    'Hit a service healthcheck URL and return status.',
    { service: z.string() },
    async ({ service }) => {
      const svc = serviceConfig(service);
      if (!svc.healthcheck) return textResult({ service, checked: false });
      try {
        const res = await fetch(svc.healthcheck, { signal: AbortSignal.timeout(5000) });
        return textResult({ service, url: svc.healthcheck, ok: res.ok, status: res.status });
      } catch (err) {
        return textResult({ service, url: svc.healthcheck, ok: false, error: (err as Error).message });
      }
    },
  );

  server.tool(
    'docker.smoke_test',
    'Run a shell command inside a service repo as a smoke test (e.g. `docker compose run --rm tests`).',
    { service: z.string(), command: z.array(z.string()).min(1) },
    async ({ service, command }) => {
      try {
        const svc = serviceConfig(service);
        const r = await new Promise<{ code: number; stdout: string; stderr: string }>((ok) => {
          const child = spawn(command[0]!, command.slice(1), { cwd: resolve(svc.repo) });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => (stdout += d.toString()));
          child.stderr.on('data', (d) => (stderr += d.toString()));
          child.on('close', (code) => ok({ code: code ?? -1, stdout, stderr }));
        });
        return textResult({
          service,
          exitCode: r.code,
          passed: r.code === 0,
          stdout: r.stdout.slice(-2000),
          stderr: r.stderr.slice(-2000),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  await runStdio(createDockerServer());
}
