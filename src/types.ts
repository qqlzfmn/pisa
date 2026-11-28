import type { Capabilities, CapabilityViolation } from "./capabilities";

export type TaskStatus = "queued" | "running" | "paused" | "succeeded" | "failed" | "cancelled" | "rewound";

/** 任务对外产生的副作用种类：rewind 的依据 */
export type EffectKind = "branch" | "push" | "pr" | "comment" | "worktree" | "merge";

export interface Effect {
  taskId: string;
  kind: EffectKind;
  /** 分类内唯一的对象标识：分支名、远程名（如 origin）、PR 编号、仓库#编号、工作目录、主干名 */
  target: string;
  /** 附加信息：分支账本存 `shared`（与上一轮共用）；push 存被推送的分支；merge 存 {"base","from","to"} */
  detail: string | null;
  createdAt: number;
}

export interface IncomingMessage {
  eventId: string;
  channel: string;
  chatId: string;
  userId: string;
  text: string;
  repo?: string;
  /** 私聊（一对一）消息 */
  isDirect?: boolean;
  /**
   * 入口已完成本地鉴权（web 用 token 认证操作者）：
   * 跳过单英文词误触防护与原请求者校验，IM 消息不带此字段。
   */
  admin?: boolean;
  /** 回复的是哪条消息（用于接续对应任务） */
  replyToMessageId?: number;
  /** 直接续跑这个任务，跳过命令里的任务号（PR 评论绑定用） */
  continueFrom?: string;
  /** 任务完成后回帖到该 PR */
  replyPr?: number;
  /** 任务完成后回帖到该 Issue（与 replyPr 互斥） */
  replyIssue?: number;
  /** 回帖目标仓库（owner/repo）；缺省时用 github 配置的单仓库 */
  replyRepo?: string;
  receivedAt?: number;
  /**
   * 会话线程键：同一线程的后续消息归到这里，由入口按自身语义给出
   * （Telegram 论坛话题、GitHub Issue/PR、Webhook 调用方的业务单号）。
   * 缺省时由 core 按「回复的任务」或「本条消息」成线程。
   */
  threadKey?: string;
  /** 线程内的消息标识；缺省用 eventId。评论 id、平台消息 id 比 eventId 更稳定 */
  messageKey?: string;
  /** 消息版本（编辑时间等）：同一消息的不同版本落到同一任务，只留痕 */
  version?: string;
  /** 触发者：入口侧真实发起人；缺省用 userId（PR 评论这类以配置身份投递的入口要显式给） */
  actor?: string;
  /**
   * 消息是否显式 @ 了机器人。缺省由 core 推断：私聊或正文带触发词视为已 @。
   * 群聊里没 @ 的消息由各入口自己置 false，准入策略据此决定收不收。
   */
  mentioned?: boolean;
  /** 任务类型；缺省按普通开发任务处理 */
  mode?: TaskMode;
  /** 队列优先级；缺省 normal。自动改进提案写 low，人类任务默认 normal */
  queuePriority?: TaskQueuePriority;
}

/** work：改代码并交付；review：只读评审，不建分支、不交付 */
export type TaskMode = "work" | "review";

/**
 * 任务通道：human 是人类追问（continue / resume / PR 评论续跑），
 * 并发满时可占用额外保留槽位；normal 是新派活，只能使用普通槽位。
 */
export type TaskPriority = "normal" | "human";

/** 用户可设的队列优先级：排队领取顺序按 high → normal → low */
export type TaskQueuePriority = "high" | "normal" | "low";

/** 队列优先级的唯一清单：API 校验与页面下拉都从它取值，顺序即展示与排队顺序 */
export const QUEUE_PRIORITIES: readonly TaskQueuePriority[] = ["high", "normal", "low"];

/** 派活时的准入凭据：来源、真实发起人、当时怎么判的；策略改版不影响已创建的任务 */
export interface TaskMandate {
  source: string;
  actor: string;
  listed: boolean;
  mentioned: boolean;
  decision: "allow" | "deny";
  mode: "off" | "observe" | "auto";
  /** observe 模式下这里记录「本会被拒绝」的原因，便于事后审计 */
  reason: string | null;
}

export interface Task {
  id: string;
  source: string;
  channel: string;
  chatId: string;
  requester: string;
  repo: string;
  prompt: string;
  status: TaskStatus;
  branch: string | null;
  prUrl: string | null;
  sessionId: string | null;
  /** 续跑时的起点分支（上一轮的分支） */
  baseRef: string | null;
  /** 上一轮任务的上下文，注入 Worker 提示词 */
  context: string | null;
  /** 任务完成后回帖到该 PR；null 表示不回帖 */
  replyPr: number | null;
  /** 任务完成后回帖到该 Issue；null 表示不回帖 */
  replyIssue: number | null;
  /** 任务完成后回帖到该仓库；null 表示回退到 github 配置的单仓库 */
  replyRepo: string | null;
  /** 任务类型：review 只读评审，不建分支、不交付。建任务时定死，落库即有意义，读侧无需兜底 */
  mode: TaskMode;
  /** 任务通道。建任务时定死；human 可占保留槽位 */
  priority: TaskPriority;
  /** 用户可设的队列优先级，自动改进提案写 low。建任务时定死 */
  queuePriority: TaskQueuePriority;
  /** 手动排队顺序：越小越靠前；拖拽时写入，缺省 0 */
  queueRank?: number;
  /** 派活时的准入判定；旧任务没有这条记录 */
  mandate?: TaskMandate | null;
  /** 派活时的策略版本；恢复前与当前版本比对后重校验 */
  policyVersion?: string | null;
  /** 执行时解析出的运行能力清单；老任务没有快照 */
  capabilities?: Capabilities | null;
  summary: string | null;
  error: string | null;
  /** 交付（推送/建 PR/回帖）未完成的原因；已成功或没有待补的交付时为 null */
  deliveryError?: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  cancelRequested: boolean;
  /** 用户把运行中的任务拖回队列的意图；与取消一样先落库，重启后据此回到 queued 而不是 cancelled。缺省 false */
  requeueRequested?: boolean;
  /** 代次：每放回队列一次加一；生命周期回执的幂等键按代次区分，同一代次只投递一次。缺省 0 */
  generation?: number;
}

/**
 * Store.transition 能写进列的子集：只列 SQL 里真实存在的字段。
 * Task 上其余字段（mode/priority/queuePriority/mandate/generation…）在任务创建后不可改，
 * 传进来应当编译失败，而不是被静默丢弃还返回 true。
 */
export interface SettlePatch {
  branch?: string | null;
  prUrl?: string | null;
  sessionId?: string | null;
  baseRef?: string | null;
  context?: string | null;
  replyPr?: number | null;
  replyIssue?: number | null;
  replyRepo?: string | null;
  priority?: TaskPriority;
  summary?: string | null;
  error?: string | null;
  deliveryError?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
}

export interface WorkerResult {
  ok: boolean;
  summary: string;
  error?: string;
  exitCode: number;
  /** 本次执行被 guard 拦下的越界调用；由 Router 写进任务记录 */
  violations?: CapabilityViolation[];
  /** 本次执行实际使用的能力清单 */
  capabilities?: Capabilities;
}

/** 发送回执：拿到消息 id 才能把「回复」绑定回任务 */
export interface DeliveryReceipt {
  messageId?: string;
}

export interface ChannelAdapter {
  name: string;
  start(onMessage: (m: IncomingMessage) => Promise<void> | void): Promise<void>;
  send(chatId: string, text: string): Promise<DeliveryReceipt | void>;
  stop(): Promise<void>;
  /** 支持命令菜单的通道（Telegram）用它注册；不支持可以不实现 */
  setCommands?(commands: ReadonlyArray<{ command: string; description: string }>): Promise<void>;
}

export interface DeliveryResult {
  branch?: string;
  prUrl?: string;
  files: string[];
  pushed: boolean;
  /** 命中敏感路径、未进入提交的文件；任务照常成功，但回执要列出 */
  blocked: string[];
  /** 推送/建 PR 未完成（已入队重试）：任务照常成功，但交付还没落地 */
  deliveryError?: string;
  /** 交付途中发现取消：任务转 cancelled，不再往外推 */
  cancelled?: boolean;
}

/** 状态机允许的跃迁，唯一事实源 */
export const ALLOWED: Record<TaskStatus, TaskStatus[]> = {
  queued: ["running", "cancelled"],
  running: ["paused", "succeeded", "failed", "cancelled"],
  // 中断：进程重启时从 running 转入；只能由请求者恢复或放弃
  paused: ["running", "cancelled"],
  // 终态任务可被 rewind 标记；rewound 自身不可再迁出
  succeeded: ["rewound"],
  failed: ["rewound"],
  cancelled: ["rewound"],
  rewound: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED[from].includes(to);
}
