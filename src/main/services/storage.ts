import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SETTINGS,
  type BatchJob,
  type ChatSession,
  type CloudProfile,
  type CloudProviderConfig,
  type DatasourceConfig,
  type FileRecord,
  type McpServerConfig,
  type SearchProvider,
  type Settings,
  type SshHostConfig,
  type TodoRunRecord,
  type TodoTask
} from '../../shared/types';
import { decryptSecret, encryptSecret } from '../util/cryptoBox';

const SEARCH_PROVIDERS: SearchProvider[] = ['auto', 'bing', 'baidu', 'tavily'];

const SETTINGS_FILE = 'settings.json';
const SESSIONS_FILE = 'sessions.json';
const INDEX_FILE = 'file-index.json';
const TODOS_FILE = 'todos.json';
const DATASOURCES_FILE = 'datasources.json';
const SSH_HOSTS_FILE = 'ssh-hosts.json';
const MCP_SERVERS_FILE = 'mcp-servers.json';
const BATCH_JOBS_FILE = 'batch-jobs.json';

const MAX_TODO_RUNS = 300;
const MAX_BATCH_JOBS = 50;

interface TodosFileShape {
  tasks: TodoTask[];
  runs: TodoRunRecord[];
}

interface IndexFileShape {
  files: FileRecord[];
  savedAt: number;
}

export class StorageService {
  private readonly dir: string;
  private indexWriteTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingIndex: FileRecord[] | null = null;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  get dataDir(): string {
    return this.dir;
  }

  private filePath(name: string): string {
    return path.join(this.dir, name);
  }

  private readJson<T>(name: string, fallback: T): T {
    const file = this.filePath(name);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf-8');
    } catch (err) {
      // 首次运行文件不存在属正常；其他读取异常（权限等）告警后走默认值
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[storage] ${name} 读取失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      return fallback;
    }
    try {
      return JSON.parse(raw) as T;
    } catch (err) {
      // 解析失败：改名保留坏文件供用户排查，防止被下次写入永久覆盖
      const backup = `${file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(file, backup);
        console.warn(`[storage] ${name} 解析失败，已改名保留为 ${path.basename(backup)}: ${err instanceof Error ? err.message : String(err)}`);
      } catch {
        console.warn(`[storage] ${name} 解析失败且备份改名失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      return fallback;
    }
  }

  private writeJson(name: string, data: unknown): void {
    const target = this.filePath(name);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf-8');
    fs.renameSync(tmp, target);
  }

  loadSettings(): Settings {
    // cloud 为 M1 前的旧字段，仅在迁移时读取
    const saved = this.readJson<Partial<Settings> & { cloud?: CloudProviderConfig }>(
      SETTINGS_FILE,
      {}
    );
    const rawConcurrent = Number(saved.scheduler?.maxConcurrent);
    const rawMaxSteps = Number(saved.agent?.maxSteps);
    // 旧默认值 duckduckgo（受限网络不可用，引擎已移除）：读取时归一为 auto 并随下次保存落盘
    const savedProvider = saved.search?.provider as SearchProvider | 'duckduckgo' | undefined;
    const provider: SearchProvider =
      savedProvider && savedProvider !== 'duckduckgo' && SEARCH_PROVIDERS.includes(savedProvider)
        ? savedProvider
        : 'auto';
    // M1：旧单配置 cloud 读取时包装为 cloudProfiles 首条（label 取模型名），下次保存落盘
    const legacy = saved.cloud;
    const migrated: CloudProfile[] = legacy
      ? [
          {
            id: randomUUID(),
            label: legacy.model || '云端模型',
            baseURL: legacy.baseURL || DEFAULT_SETTINGS.cloudProfiles[0].baseURL,
            apiKey: legacy.apiKey || '',
            model: legacy.model || DEFAULT_SETTINGS.cloudProfiles[0].model
          }
        ]
      : [];
    const selectedProfiles =
      saved.cloudProfiles && saved.cloudProfiles.length > 0
        ? saved.cloudProfiles
        : migrated.length > 0
          ? migrated
          : [DEFAULT_SETTINGS.cloudProfiles[0]];
    // apiKey 落盘加密：读取时统一解密；非 enc: 值原样透传（兼容旧明文档案）
    const cloudProfiles = selectedProfiles.map((p) => ({
      ...p,
      apiKey: decryptSecret(typeof p.apiKey === 'string' ? p.apiKey : '')
    }));
    const activeCloudId = cloudProfiles.some((p) => p.id === saved.activeCloudId)
      ? (saved.activeCloudId as string)
      : cloudProfiles[0].id;
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      cloudProfiles,
      activeCloudId,
      ollama: { ...DEFAULT_SETTINGS.ollama, ...(saved.ollama ?? {}) },
      search: {
        provider,
        tavilyApiKey: decryptSecret(saved.search?.tavilyApiKey ?? DEFAULT_SETTINGS.search.tavilyApiKey)
      },
      indexDirs: saved.indexDirs?.length ? saved.indexDirs : DEFAULT_SETTINGS.indexDirs,
      excludeGlobs: saved.excludeGlobs?.length ? saved.excludeGlobs : DEFAULT_SETTINGS.excludeGlobs,
      scheduler: {
        maxConcurrent: Number.isFinite(rawConcurrent)
          ? Math.min(8, Math.max(1, Math.floor(rawConcurrent)))
          : DEFAULT_SETTINGS.scheduler.maxConcurrent
      },
      siteCredentials: Object.fromEntries(
        Object.entries(saved.siteCredentials ?? {}).map(([site, c]) => [
          site,
          { ...c, password: decryptSecret(c.password) }
        ])
      ),
      agent: {
        maxSteps: Number.isFinite(rawMaxSteps)
          ? Math.min(30, Math.max(2, Math.floor(rawMaxSteps)))
          : DEFAULT_SETTINGS.agent.maxSteps
      },
      appearance: {
        theme:
          saved.appearance?.theme === 'light' ||
          saved.appearance?.theme === 'dark' ||
          saved.appearance?.theme === 'system'
            ? saved.appearance.theme
            : 'system'
      },
      memory: {
        enabled: saved.memory?.enabled !== false
      }
    };
  }

  saveSettings(settings: Settings): void {
    const credentials = Object.fromEntries(
      Object.entries(settings.siteCredentials ?? {}).map(([site, c]) => [
        site,
        { ...c, password: encryptSecret(c.password) }
      ])
    );
    // apiKey/tavilyApiKey 与站点密码同等待遇：落盘加密，内存态保持明文
    const cloudProfiles = (settings.cloudProfiles ?? []).map((p) => ({
      ...p,
      apiKey: encryptSecret(p.apiKey ?? '')
    }));
    this.writeJson(SETTINGS_FILE, {
      ...settings,
      cloudProfiles,
      search: {
        ...settings.search,
        tavilyApiKey: encryptSecret(settings.search?.tavilyApiKey ?? '')
      },
      siteCredentials: credentials
    });
  }

  listSessions(): ChatSession[] {
    const sessions = this.readJson<ChatSession[]>(SESSIONS_FILE, []);
    return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  saveSession(session: ChatSession): void {
    const sessions = this.readJson<ChatSession[]>(SESSIONS_FILE, []);
    const idx = sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      sessions[idx] = session;
    } else {
      sessions.push(session);
    }
    this.writeJson(SESSIONS_FILE, sessions);
  }

  deleteSession(id: string): void {
    const sessions = this.readJson<ChatSession[]>(SESSIONS_FILE, []).filter((s) => s.id !== id);
    this.writeJson(SESSIONS_FILE, sessions);
  }

  loadIndex(): FileRecord[] {
    return this.readJson<IndexFileShape>(INDEX_FILE, { files: [], savedAt: 0 }).files;
  }

  loadTodos(): TodosFileShape {
    const saved = this.readJson<Partial<TodosFileShape>>(TODOS_FILE, {});
    return {
      tasks: Array.isArray(saved.tasks) ? saved.tasks : [],
      runs: Array.isArray(saved.runs) ? saved.runs : []
    };
  }

  saveTodos(tasks: TodoTask[], runs: TodoRunRecord[]): void {
    // 复制后排序：不改变调用方传入数组的顺序
    const trimmed = [...runs]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, MAX_TODO_RUNS);
    this.writeJson(TODOS_FILE, { tasks, runs: trimmed });
  }

  loadDatasources(): DatasourceConfig[] {
    const saved = this.readJson<DatasourceConfig[]>(DATASOURCES_FILE, []);
    return (Array.isArray(saved) ? saved : []).map((d) => ({
      ...d,
      password: decryptSecret(d.password ?? '')
    }));
  }

  saveDatasources(list: DatasourceConfig[]): void {
    this.writeJson(
      DATASOURCES_FILE,
      list.map((d) => ({ ...d, password: encryptSecret(d.password) }))
    );
  }

  loadSshHosts(): SshHostConfig[] {
    const saved = this.readJson<SshHostConfig[]>(SSH_HOSTS_FILE, []);
    return (Array.isArray(saved) ? saved : []).map((h) => ({
      ...h,
      password: decryptSecret(h.password ?? ''),
      passphrase: decryptSecret(h.passphrase ?? '')
    }));
  }

  saveSshHosts(list: SshHostConfig[]): void {
    this.writeJson(
      SSH_HOSTS_FILE,
      list.map((h) => ({
        ...h,
        password: encryptSecret(h.password ?? ''),
        passphrase: encryptSecret(h.passphrase ?? '')
      }))
    );
  }

  loadMcpServers(): McpServerConfig[] {
    const saved = this.readJson<McpServerConfig[]>(MCP_SERVERS_FILE, []);
    return Array.isArray(saved) ? saved : [];
  }

  saveMcpServers(list: McpServerConfig[]): void {
    this.writeJson(MCP_SERVERS_FILE, list);
  }

  /** 批量巡检作业索引（只存作业元数据与状态，实例结果单独按作业增量落盘） */
  loadBatchJobs(): BatchJob[] {
    const saved = this.readJson<BatchJob[]>(BATCH_JOBS_FILE, []);
    return Array.isArray(saved) ? saved : [];
  }

  saveBatchJobs(list: BatchJob[]): void {
    this.writeJson(BATCH_JOBS_FILE, list.slice(0, MAX_BATCH_JOBS));
  }

  saveIndex(files: FileRecord[]): void {
    this.pendingIndex = files;
    if (this.indexWriteTimer) return;
    this.indexWriteTimer = setTimeout(() => {
      this.indexWriteTimer = null;
      if (this.pendingIndex) {
        this.writeJson(INDEX_FILE, { files: this.pendingIndex, savedAt: Date.now() });
        this.pendingIndex = null;
      }
    }, 3000);
    this.indexWriteTimer.unref?.();
  }

  flushIndex(): void {
    if (this.indexWriteTimer) {
      clearTimeout(this.indexWriteTimer);
      this.indexWriteTimer = null;
    }
    if (this.pendingIndex) {
      this.writeJson(INDEX_FILE, { files: this.pendingIndex, savedAt: Date.now() });
      this.pendingIndex = null;
    }
  }
}

let storage: StorageService | null = null;

export function initStorage(dir: string): StorageService {
  storage = new StorageService(dir);
  return storage;
}

export function getStorage(): StorageService {
  if (!storage) throw new Error('storage not initialized');
  return storage;
}
