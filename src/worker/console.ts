import Fastify from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { REMOTE_TOOL_OPS } from '../protocol/remote-tools.js';
import type { LocalRepoConfig } from './tool-executor.js';
import { workerPage } from './worker-page.js';

export interface Sharing {
  repos: LocalRepoConfig[];
  agents: string[];
}

const schema = z.object({
  agents: z.array(z.string()),
  repos: z.array(z.object({
    repoId: z.string().regex(/^[\w.-]{1,100}$/),
    rootDir: z.string().refine(path.isAbsolute),
    allowedSubdirs: z.array(z.string().min(1)).min(1),
    allowedExtensions: z.array(z.string()).optional(),
    allowedOps: z.array(z.enum(REMOTE_TOOL_OPS)).optional()
  }).strict()).max(64)
}).strict();

export function diagnose(repo: LocalRepoConfig) {
  const root = path.resolve(repo.rootDir);
  return (repo.allowedSubdirs?.length ? repo.allowedSubdirs : ['.']).map(sub => {
    const dir = path.resolve(root, sub);
    try {
      if (path.isAbsolute(sub) || sub.includes('\\') || sub.split('/').includes('..') ||
          (sub !== '.' && path.relative(root, dir).split(path.sep).join('/') !== sub)) {
        throw Error('请使用规范的相对子目录');
      }
      let current = root;
      for (const part of ['', ...sub.split('/')]) {
        current = path.join(current, part);
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw Error('不允许符号链接');
        if (!stat.isDirectory()) throw Error('不是目录');
      }
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
      return { dir, ok: true, message: '可读取' };
    } catch (error) {
      const e = error as NodeJS.ErrnoException;
      return { dir, ok: false, message: e.code === 'ENOENT' ? '目录不存在' : e.code ?? e.message };
    }
  });
}

function detect() {
  const bins: Record<string,string> = {
    codex: process.env.CODEX_BIN || 'codex', pi: process.env.PI_BIN || 'pi',
    'claude-code': process.env.CLAUDE_BIN || 'claude', acp: process.env.ACP_AGENT_BIN || ''
  };
  return Object.entries(bins).map(([name, bin]) => ({
    name, installed: !!bin && (process.env.PATH || '').split(path.delimiter).some(folder =>
      (process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']).some(ext => {
        try {
          const file = path.resolve(folder, bin + ext);
          fs.accessSync(file, fs.constants.X_OK);
          return fs.statSync(file).isFile();
        } catch { return false; }
      }))
  }));
}

export async function openConsole(opts: {
  nodeId: string; url: string; mode: string; port: number; storage?: string; initial: LocalRepoConfig[];
  status: () => { online: boolean; busy: boolean };
  apply: (next: Sharing) => () => void;
}) {
  const { nodeId, mode, port } = opts;
  const dir = opts.storage ?? path.join(os.homedir(), '.agent-coordination', 'sharing');
  const key = createHash('sha256').update(JSON.stringify([nodeId, opts.url, mode])).digest('hex');
  const file = path.join(dir, key + '.json');
  const normalize = (repos: LocalRepoConfig[]) => repos.map(r => ({
    ...r, rootDir: path.resolve(r.rootDir), allowedSubdirs: r.allowedSubdirs?.length ? r.allowedSubdirs : ['.']
  }));
  let state: Sharing = fs.existsSync(file) ? schema.parse(JSON.parse(fs.readFileSync(file,'utf8'))) :
    { agents: [], repos: normalize(opts.initial) };
  if (opts.initial.length) state.repos = normalize(opts.initial);
  if (mode === 'tools-only') state.agents = [];
  const app = Fastify({ bodyLimit: 65536 });
  let origin = 'http://127.0.0.1:' + port;
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control','no-store').header('X-Frame-Options','DENY')
      .header('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    if ('http://' + req.host !== origin || (req.headers.origin && req.headers.origin !== origin) ||
        (req.url !== '/' && req.headers['x-worker-console'] !== '1')) return reply.code(403).send();
  });
  app.get('/', async (_, reply) => reply.type('text/html; charset=utf-8').send(workerPage));
  app.get('/state', async () => ({ nodeId, mode, ...opts.status(), ...state, detected: detect(),
    checks: state.repos.map(diagnose) }));
  app.post('/browse', async (req, reply) => {
    const folder = z.object({ folder:z.string() }).parse(req.body).folder || os.homedir();
    try {
      const here = fs.realpathSync(folder);
      return { here, parent:path.dirname(here), children: fs.readdirSync(here,{withFileTypes:true})
        .filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => path.join(here,d.name)).sort() };
    } catch { return reply.code(400).send({ message:'无法访问此目录' }); }
  });
  app.post('/save', async (req, reply) => {
    const parsed = schema.safeParse(req.body);
    const bad = (message:string) => reply.code(400).send({ message });
    if (!parsed.success) return bad('请检查仓库 ID、绝对路径和授权子目录');
    const next = parsed.data;
    if (new Set(next.repos.map(r=>r.repoId)).size !== next.repos.length) return bad('仓库 ID 重复');
    for (const repo of next.repos) {
      const failure = diagnose(repo).find(c => !c.ok);
      if (failure) return bad(failure.dir + ' · ' + failure.message);
    }
    const agents = detect();
    if (next.agents.some(name => mode !== 'full' || !agents.some(a => a.name === name && a.installed))) return bad('无法启用该 Agent');
    if (opts.status().busy) return reply.code(409).send({message:'有任务正在运行，请稍后保存'});
    const activate = opts.apply(next);
    fs.mkdirSync(dir,{ recursive:true, mode:0o700 });
    const temp = file + randomUUID();
    fs.writeFileSync(temp,JSON.stringify(next),{flag:'wx',mode:0o600});
    fs.renameSync(temp,file);
    state = next;
    activate();
    return { saved:true };
  });
  await app.listen({ host:'127.0.0.1', port });
  origin = 'http://127.0.0.1:' + (app.server.address() as import('node:net').AddressInfo).port;
  console.log('[worker] v0.5 本机共享管理 ' + origin);
  return { app, state };
}
