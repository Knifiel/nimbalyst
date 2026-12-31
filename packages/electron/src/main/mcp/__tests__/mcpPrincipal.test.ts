// @vitest-environment node
//
// The server took the caller's session and project from the URL, under one token
// shared by every agent, so any agent could act as any session in any project.
// These run the real servers on loopback, over both transports.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  sessions: {} as Record<string, {
    provider: string; workspacePath: string;
    worktreePath?: string; worktreeProjectPath?: string; worktreeIsArchived?: boolean;
  }>,
  permission: vi.fn(async (..._args: unknown[]) => ({ content: [{ type: 'text', text: '{"behavior":"allow"}' }], isError: false })),
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: async (id: string) => h.sessions[id] ?? null },
}));
vi.mock('../tools/interactiveToolHandlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/interactiveToolHandlers')>()),
  handleToolPermission: h.permission,
}));

import { McpConfigService, type McpConfigServiceDeps } from '@nimbalyst/runtime/ai/server/services/McpConfigService';
import { setProjectAskTools } from '../projectAskTools';
import { generateMcpAuthToken, mintMcpToken } from '../mcpAuth';
import { shutdownHttpServer, startMcpHttpServer } from '../httpServer';
import { shutdownExtensionDevServer, startExtensionDevServer } from '../extensionDevServer';
import { clearWorktreeIdentityCache, resolveNestedCloneWorktreeProject } from '../../utils/workspaceDetection';

const OWN = '/projects/own';
const OTHER = '/projects/other';
let port = 0;
let devPort = 0;
let launchToken = '';

beforeAll(async () => {
  launchToken = generateMcpAuthToken();
  port = (await startMcpHttpServer(39456)).port;
  devPort = (await startExtensionDevServer(39556)).port;
});
afterAll(async () => {
  await Promise.all([shutdownHttpServer(), shutdownExtensionDevServer()]);
});
beforeEach(() => {
  h.sessions = { mine: { provider: 'claude-code', workspacePath: OWN }, theirs: { provider: 'claude-code', workspacePath: OTHER } };
  h.permission.mockClear();
});

const sessionToken = (sessionId = 'mine', workspacePath = OWN) => mintMcpToken({ sessionId, workspacePath })!;
const query = (params: Record<string, string>) => new URLSearchParams(params).toString();
const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } };

function send(token: string | null, url: string, init: { method?: string; body?: unknown; transport?: string } = {}) {
  return fetch(url, {
    method: init.method ?? 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(init.transport ? { 'mcp-session-id': init.transport } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
}
const mcp = (params: Record<string, string> = {}, base = port) => `http://127.0.0.1:${base}/mcp${base === port ? '/host' : ''}?${query(params)}`;

/** Open an SSE stream and return its status and, when accepted, its message URL. */
function openSse(token: string, url: string): Promise<{ status: number; endpoint?: string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } }, (res) => {
      const close = () => req.destroy();
      if (res.statusCode !== 200) { res.resume(); resolve({ status: res.statusCode!, close }); return; }
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        const endpoint = /data: (\S+)/.exec(text)?.[1];
        if (endpoint) resolve({ status: 200, endpoint: new URL(endpoint, url).toString(), close });
      });
      res.on('error', () => {});
    });
    req.on('error', reject);
  });
}

describe.each(['unified', 'extension-dev'] as const)('a session token on the %s server', (name) => {
  const base = () => (name === 'unified' ? port : devPort);

  it('is accepted for its own project and refused for another, on both transports', async () => {
    expect((await send(sessionToken(), mcp({ workspacePath: OWN }, base()), { body: initialize })).status).toBe(200);
    expect((await send(sessionToken(), mcp({ workspacePath: OTHER }, base()), { body: initialize })).status).toBe(403);

    const own = await openSse(sessionToken(), mcp({ workspacePath: OWN }, base()));
    expect(own.status).toBe(200);
    own.close();
    expect((await openSse(sessionToken(), mcp({ workspacePath: OTHER }, base()))).status).toBe(403);
  });

  it('cannot use a connection another session opened', async () => {
    const opened = await send(sessionToken(), mcp({ workspacePath: OWN }, base()), { body: initialize });
    const transport = opened.headers.get('mcp-session-id')!;
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    const sibling = sessionToken('sibling');
    for (const method of ['POST', 'GET', 'DELETE']) {
      expect((await send(sibling, mcp({}, base()), { method, transport, ...(method === 'POST' ? { body: list } : {}) })).status, method).toBe(403);
    }
    expect((await send(sessionToken(), mcp({}, base()), { transport, body: list })).status).toBe(200);

    const sse = await openSse(sessionToken(), mcp({ workspacePath: OWN }, base()));
    expect((await send(sibling, sse.endpoint!, { body: list })).status).toBe(403);
    expect((await send(sessionToken(), sse.endpoint!, { body: initialize })).status).toBe(202);
    sse.close();
  });
});

// /restart resumes the session named here, so it has to be the token's own.
it('refuses a session token that names another caller to the extension-dev server', async () => {
  const url = (callerSessionId: string) => mcp({ workspacePath: OWN, callerSessionId }, devPort);
  expect((await send(sessionToken(), url('mine'), { body: initialize })).status).toBe(200);
  expect((await send(sessionToken(), url('sibling'), { body: initialize })).status).toBe(403);
  expect((await openSse(sessionToken(), url('sibling'))).status).toBe(403);
});

describe('who the unified server says is calling', () => {
  it('refuses a session token that names another session', async () => {
    expect((await send(sessionToken(), mcp({ workspacePath: OWN, sessionId: 'mine' }), { body: initialize })).status).toBe(200);
    expect((await send(sessionToken(), mcp({ workspacePath: OWN, sessionId: 'sibling' }), { body: initialize })).status).toBe(403);
    expect((await openSse(sessionToken(), mcp({ workspacePath: OWN, sessionId: 'theirs' }))).status).toBe(403);
  });

  it('refuses a token whose session, project or signature was edited', async () => {
    const [prefix, , signature] = sessionToken().split('.');
    const [, forged] = sessionToken('theirs', OTHER).split('.');
    for (const token of [`${prefix}.${forged}.${signature}`, `${sessionToken()}0`, 'nonsense', '']) {
      expect((await send(token, mcp({ workspacePath: OTHER, sessionId: 'theirs' }), { body: initialize })).status).toBe(401);
    }
  });

  it('accepts a worktree and its parent project as the same project', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-principal-')));
    try {
      const project = path.join(root, 'project');
      const worktree = path.join(root, 'project_worktrees', 'feature');
      const gitDir = path.join(project, '.git', 'worktrees', 'feature');
      fs.mkdirSync(gitDir, { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
      fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(worktree, '.git')}\n`);
      fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
      expect((await send(sessionToken('mine', project), mcp({ workspacePath: worktree }), { body: initialize })).status).toBe(200);
      expect((await send(sessionToken('mine', worktree), mcp({ workspacePath: project }), { body: initialize })).status).toBe(200);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // One OpenCode server holds one registration per project for all its sessions,
  // so its token names the project and the session stays a claim.
  it('lets a project token carry any session of that project, and none of another', async () => {
    const token = mintMcpToken({ sessionId: 'mine', workspacePath: OWN, sharedRegistration: true })!;
    expect((await send(token, mcp({ workspacePath: OWN, sessionId: 'mine' }), { body: initialize })).status).toBe(200);
    expect((await send(token, mcp({ workspacePath: OWN, sessionId: 'not-saved-yet' }), { body: initialize })).status).toBe(200);
    expect((await send(token, mcp({ workspacePath: OWN, sessionId: 'theirs' }), { body: initialize })).status).toBe(403);
    expect((await send(token, mcp({ workspacePath: OTHER }), { body: initialize })).status).toBe(403);
  });

  it('still serves the nim CLI, which holds the launch token and names its project per connection', async () => {
    for (const workspacePath of [OWN, OTHER]) {
      expect((await send(launchToken, mcp({ workspacePath }), { body: initialize })).status).toBe(200);
      expect((await send(launchToken, mcp({ workspacePath }, devPort), { body: initialize })).status).toBe(200);
    }
  });
});

describe('ask_project', () => {
  const call = async (token: string, method: string, params: object = {}) => {
    const url = mcp({ workspacePath: OWN, sessionId: 'mine' });
    const transport = (await send(token, url, { body: initialize })).headers.get('mcp-session-id')!;
    const text = await (await send(token, url, { transport, body: { jsonrpc: '2.0', id: 2, method, params } })).text();
    return JSON.parse(/data: (.*)/.exec(text)?.[1] ?? text);
  };
  const askArgs = { name: 'ask_project', arguments: { project: OTHER, question: 'How?' } };
  const project = () => mintMcpToken({ sessionId: 'mine', workspacePath: OWN, sharedRegistration: true })!;

  it('is offered only to a caller whose own session the token proves', async () => {
    const offered = async (token: string) =>
      (await call(token, 'tools/list')).result.tools.map((tool: { name: string }) => tool.name).filter((name: string) => /delegat|ask_project|list_askable/.test(name));
    expect((await offered(sessionToken())).sort()).toEqual(['delegate_to_project', 'list_delegation_projects']);
    expect(await offered(launchToken)).toEqual([]);
    expect(await offered(project())).toEqual([]);
  });

  it('acts as the session in the token, and refuses a caller that only claims one', async () => {
    const ask = vi.fn(async (principal: { kind?: string } | undefined) => {
      if (principal?.kind !== 'session') throw new Error('not verified');
      return { requestId: 'r1', project: OTHER };
    });
    setProjectAskTools({ ask, listAskable: vi.fn(async () => []) });
    const accepted = await call(sessionToken(), 'tools/call', askArgs);
    expect(accepted.result).toMatchObject({ isError: false });
    expect(ask).toHaveBeenLastCalledWith({ kind: 'session', sessionId: 'mine', workspacePath: OWN }, { project: OTHER, question: 'How?', requestId: undefined });
    const delegated = await call(sessionToken(), 'tools/call', { name: 'delegate_to_project', arguments: { project: OTHER, task: 'Build it' } });
    expect(delegated.result).toMatchObject({ isError: false });
    expect(ask).toHaveBeenLastCalledWith({ kind: 'session', sessionId: 'mine', workspacePath: OWN }, { project: OTHER, question: 'Build it', requestId: undefined });
    for (const token of [launchToken, project()]) {
      const refused = await call(token, 'tools/call', askArgs);
      expect(refused.result).toMatchObject({ isError: true });
    }
  });
});

describe('/permission', () => {
  const ask = (token: string, body: object) => send(token, `http://127.0.0.1:${port}/permission`, { body: { toolName: 'Bash', ...body } });

  it('refuses to raise a prompt in another session', async () => {
    expect((await ask(sessionToken(), { sessionId: 'theirs', cwd: OTHER })).status).toBe(403);
    expect(h.permission).not.toHaveBeenCalled();
  });

  it("asks in the token's own session when the CLI reports an id of its own", async () => {
    // After /clear or --resume the CLI's session_id is no longer Nimbalyst's.
    expect((await ask(sessionToken(), { sessionId: 'cli-minted', cwd: OWN })).status).toBe(200);
    expect(h.permission.mock.calls[0][1]).toBe('mine');
  });

  it("never applies another project's permission mode", async () => {
    await ask(sessionToken(), { sessionId: 'mine', cwd: OTHER });
    await ask(sessionToken(), { sessionId: 'mine', cwd: `${OWN}/packages/a` });
    expect(h.permission.mock.calls.map((call) => call[2])).toEqual([OWN, `${OWN}/packages/a`]);
  });

  it('holds a project token to its own project, and leaves the launch token alone', async () => {
    const shared = mintMcpToken({ sessionId: 'mine', workspacePath: OWN, sharedRegistration: true })!;
    expect((await ask(shared, { sessionId: 'theirs', cwd: OTHER })).status).toBe(403);
    expect(h.permission).not.toHaveBeenCalled();
    expect((await ask(shared, { sessionId: 'mine', cwd: OTHER })).status).toBe(200);
    expect((await ask(shared, { sessionId: 'mine', cwd: `${OWN}/packages/a` })).status).toBe(200);
    expect((await ask(launchToken, { sessionId: 'theirs', cwd: OTHER })).status).toBe(200);
    expect(h.permission.mock.calls.map((call) => [call[1], call[2]])).toEqual([['mine', OWN], ['mine', `${OWN}/packages/a`], ['theirs', OTHER]]);
  });
});

// Such a worktree belongs to the project it sits beside, but its git metadata
// names the clone, which is a project of its own when opened separately.
describe('the worktree of a clone inside the project', () => {
  let root = '';
  const at = (...segments: string[]) => path.join(root, ...segments);
  /** Verified git metadata for `worktree`, a linked worktree of `repo`. */
  const link = (repo: string, worktree: string) => {
    const registration = path.join(repo, '.git', 'worktrees', path.basename(worktree));
    fs.mkdirSync(registration, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${registration}\n`);
    fs.writeFileSync(path.join(registration, 'gitdir'), `${path.join(worktree, '.git')}\n`);
  };
  const shared = (workspacePath: string) => mintMcpToken({ sessionId: 'mine', workspacePath, sharedRegistration: true })!;
  const connect = async (token: string, params: Record<string, string>) => (await send(token, mcp(params), { body: initialize })).status;
  /** The directory a permission request of session `mine` is answered for. */
  const asked = async (token: string, cwd: string) => {
    h.permission.mockClear();
    expect((await send(token, `http://127.0.0.1:${port}/permission`, { body: { toolName: 'Bash', sessionId: 'mine', cwd } })).status).toBe(200);
    return h.permission.mock.calls[0][2];
  };
  /** What the session store answers for a session whose worktree has a row. */
  const row = (worktree: string, extra: { worktreeProjectPath?: string; worktreeIsArchived?: boolean } = {}) =>
    ({ worktreePath: worktree, worktreeProjectPath: at('work'), worktreeIsArchived: false, ...extra });

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-clone-')));
    for (const repo of ['work', 'work/api', 'work/web', 'other', 'other/lib', 'outsider']) fs.mkdirSync(at(repo, '.git'), { recursive: true });
    link(at('work', 'api'), at('work_worktrees', 'fix'));
    link(at('work', 'web'), at('work_worktrees', 'web-fix'));
    link(at('work', 'api'), at('work_worktrees', 'by-hand'));
    fs.symlinkSync(at('work_worktrees', 'fix'), at('work_worktrees', 'fix-link'));
    link(at('other', 'lib'), at('other_worktrees', 'lib-fix'));
    // Neither of these belongs to the project, whatever folder they sit in.
    link(at('outsider'), at('work_worktrees', 'borrowed'));
    fs.mkdirSync(at('work_worktrees', 'plain'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  beforeEach(() => {
    h.sessions.mine.workspacePath = at('work');
    h.sessions.theirs.workspacePath = at('other');
  });

  it('reaches every server of the config OpenCode gets there', async () => {
    Object.assign(h.sessions.mine, row(at('work_worktrees', 'fix')));
    const service = new McpConfigService({
      mcpServerPort: port, extensionDevServerPort: devPort, mintMcpToken,
      mcpConfigLoader: null, claudeSettingsEnvLoader: null, shellEnvironmentLoader: null,
    } satisfies McpConfigServiceDeps);
    const config = await service.getMcpServersConfig({ sessionId: 'mine', workspacePath: at('work_worktrees', 'fix'), sharedRegistration: true });
    const answers = await Promise.all(Object.entries(config).map(async ([name, server]) =>
      [name, (await send(server.headers.Authorization.slice('Bearer '.length), server.url, { body: initialize })).status]));
    expect(answers.length).toBeGreaterThan(2);
    expect(answers.filter(([, status]) => status !== 200)).toEqual([]);
  });

  // The app writes the token and the address from one path, so a pair that differs was not its own.
  it('is as an address neither the project nor another clone\'s worktree', async () => {
    const [project, fix, webFix] = [at('work'), at('work_worktrees', 'fix'), at('work_worktrees', 'web-fix')];
    for (const [token, url, status] of [[fix, fix, 200], [project, project, 200], [project, fix, 403], [fix, project, 403], [fix, webFix, 403]] as const) {
      expect(await connect(sessionToken('mine', token), { workspacePath: url }), `${token} at ${url}`).toBe(status);
    }
  });

  it('is a session\'s own only by the row of that session', async () => {
    const fix = at('work_worktrees', 'fix');
    const claim = (workspacePath: string) => connect(shared(workspacePath), { workspacePath, sessionId: 'mine' });
    expect(await claim(fix), 'no row').toBe(403);

    Object.assign(h.sessions.mine, row(fix));
    expect(await claim(fix)).toBe(200);
    for (const lookalike of [at('work_worktrees', 'by-hand'), at('work_worktrees', 'web-fix'), at('work_worktrees', 'fix-link'), path.join(fix, 'src'), at('work_worktrees', 'fix2')]) {
      expect(await claim(lookalike), lookalike).toBe(403);
    }

    // Left out, the worktree's project is the session's, as everywhere else that reads the two.
    Object.assign(h.sessions.mine, row(fix, { worktreeProjectPath: undefined }));
    expect(await claim(fix), 'row without its project').toBe(200);

    Object.assign(h.sessions.mine, row(fix, { worktreeIsArchived: true }));
    expect(await claim(fix), 'archived row').toBe(403);
    for (const worktreeProjectPath of [at('other'), at('work', 'api')]) {
      Object.assign(h.sessions.mine, row(fix, { worktreeProjectPath }));
      expect(await claim(fix), `row of ${worktreeProjectPath}`).toBe(403);
    }
  });

  // The app never writes one, and only the project's own identity check looks past it.
  it('PM-14 is not named by a token path with a trailing slash, as the project and its own worktree are', async () => {
    const [project, own, fix] = [at('work'), at('work_worktrees', 'own'), at('work_worktrees', 'fix')];
    link(project, own);
    clearWorktreeIdentityCache();
    Object.assign(h.sessions.mine, row(fix));
    const claim = (workspacePath: string) => connect(shared(workspacePath), { workspacePath, sessionId: 'mine' });
    for (const [workspacePath, slashed] of [[project, 200], [own, 200], [fix, 403]] as const) {
      expect(await claim(workspacePath), workspacePath).toBe(200);
      expect(await claim(`${workspacePath}/`), `${workspacePath}/`).toBe(slashed);
    }
  });

  // An agent of the clone can write everything this changes on disk: the clone and its own worktrees folder.
  it('does not become the project by being moved on disk', async () => {
    const [project, clone, own] = [at('work'), at('work', 'api'), at('work', 'api_worktrees', 'own')];
    const moved = at('work', 'api_worktrees', 'up_worktrees', 'own');
    link(clone, own);
    const refused = async (when: string) => {
      for (const workspacePath of [project, own]) {
        expect.soft(await connect(shared(own), { workspacePath, sessionId: 'mine' }), `${when}: project token at ${workspacePath}`).toBe(403);
      }
      expect.soft(await connect(sessionToken('mine', own), { workspacePath: project }), `${when}: session token`).toBe(403);
      expect.soft(await asked(sessionToken('mine', own), project), `${when}: permission directory`).toBe(own);
      expect.soft(await connect(shared(own), { workspacePath: own }), `${when}: its own address`).toBe(200);
    };
    clearWorktreeIdentityCache();
    await refused('as the app made it');

    fs.symlinkSync(project, at('work', 'api_worktrees', 'up'));
    fs.rmSync(own, { recursive: true });
    link(clone, moved);
    fs.symlinkSync(moved, own);
    clearWorktreeIdentityCache();
    expect(resolveNestedCloneWorktreeProject(own)).toBe(project);
    await refused('moved');
  });

  it('is refused to another project, and takes no other session', async () => {
    const [fix, other] = [at('work_worktrees', 'fix'), at('other')];
    expect(await connect(sessionToken('theirs', other), { workspacePath: fix })).toBe(403);
    expect(await connect(shared(other), { workspacePath: other, sessionId: 'mine' })).toBe(403);
    expect(await connect(shared(at('other_worktrees', 'lib-fix')), { sessionId: 'mine' })).toBe(403);
    expect(await connect(shared(fix), { workspacePath: fix, sessionId: 'theirs' })).toBe(403);
  });

  it('does not make the clone, or a folder that only sits there, the project', async () => {
    for (const workspacePath of [at('work', 'api'), at('work_worktrees', 'borrowed'), at('work_worktrees', 'plain')]) {
      expect(await connect(shared(workspacePath), { workspacePath, sessionId: 'mine' }), workspacePath).toBe(403);
      expect(await connect(sessionToken('mine', at('work')), { workspacePath }), workspacePath).toBe(403);
    }
  });

  it('keeps its own directory on a permission request, and an unrelated one is still replaced', async () => {
    const project = at('work');
    const fix = at('work_worktrees', 'fix');
    for (const token of [sessionToken('mine', project), shared(project)]) {
      for (const cwd of [fix, path.join(fix, 'src')]) expect(await asked(token, cwd)).toBe(cwd);
      for (const cwd of [at('other'), at('other_worktrees', 'lib-fix'), at('work_worktrees', 'borrowed'), at('work_worktrees', 'plain')]) {
        expect(await asked(token, cwd), cwd).toBe(project);
      }
    }
    // The clone opened as its own project still owns its worktree.
    expect(await asked(sessionToken('mine', at('work', 'api')), fix)).toBe(fix);
  });
});

it('no config handed to a session-bound agent carries the launch token', async () => {
  const service = new McpConfigService({
    mcpServerPort: port, extensionDevServerPort: devPort, mintMcpToken,
    extensionMcpServerNamesLoader: () => ['slides'],
    mcpConfigLoader: null, claudeSettingsEnvLoader: null, shellEnvironmentLoader: null,
  } satisfies McpConfigServiceDeps);
  for (const extra of [{}, { toolProxy: true as const }, { sharedRegistration: true }]) {
    const config = await service.getMcpServersConfig({ sessionId: 'mine', workspacePath: OWN, ...extra });
    expect(JSON.stringify(config)).not.toContain(launchToken);
    for (const server of Object.values(config)) {
      // Each entry has to be usable as handed out, not merely free of the secret.
      const res = await send(server.headers.Authorization.slice('Bearer '.length), server.url, { body: initialize });
      expect(res.status, server.url).toBe(200);
    }
  }
});
