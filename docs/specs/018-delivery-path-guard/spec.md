# 018 · 交付提交拦截敏感路径与凭据

- 状态：implemented
- 关联：001（交付链路）、015（CI 工作流）
- 依赖：无

## 1. 问题

`GitDeliverer.deliver` 调 `commitAll`（`src/git.ts`），内部是 `git add -A`，对路径零筛选。工作副本里写出的 `.env`、`.github/workflows/*.yml` 会进入提交，出现在回执的文件清单里；`delivery.push` 打开后直接进远端分支。工作流文件推上去后会在 CI 里用仓库凭据自动运行，等于把「评论派活」升级成「远端代码执行」。agent 也能改 `.gitignore` 让敏感文件进入索引，所以按 pathspec 分拣比信任 `.gitignore` 可靠。

只看文件名挡不住把凭据换个名字：私钥存成 `notes.txt`、token 内联进 `README.md` 都能进提交。副作用动作（推送）落地前需要可验证的检查，所以再按索引的新增内容判一遍。

复现（改动前）：工作副本同时改动 `a.txt`，新增 `.env` 与 `.github/workflows/ci.yml`，`commitAll` 后 `git show --name-only HEAD` 输出三个文件，`.env` 在回执中可见。内容方面：`notes.txt` 写入私钥块、`README.md` 追加 30 位 `ghp_` token，`commitAll` 返回 `blocked: []`，三份文件全部进入提交。

## 2. 目标

- 敏感路径与凭据不进入交付提交，因此也不进入推送与 PR
- 拦截结果不静默吞掉：回执列出未提交的路径，任务仍按成功处理
- 全部改动都被拦下时不产生空提交
- 路径判定不依赖 `.gitignore`；内容判定只看本次新增行，历史里的样例文本不误伤

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `src/git.ts` 导出 `isSensitivePath(path)`：命中 `.github/workflows/**`、`.github/actions/**`、`.env*`、`*.pem`、`*.key`、`id_*`、`.npmrc`、`.netrc`、`**/secrets*` |
| FR-002 | `commitAll` 在 `git add -A` 后用 `git diff --cached --name-only -z` 展开索引，路径命中 `isSensitivePath` 或新增行命中内容特征的文件先 `git reset -- <path>`，再提交剩余文件 |
| FR-003 | `commitAll` 返回 `CommitResult`：原 `ExecResult` 字段外加 `files`（已提交）与 `blocked`（被拦下）；全被拦下时返回 `code: 0` 且不执行 commit |
| FR-004 | `DeliveryResult` 增加 `blocked: string[]`；回执在文件清单后追加「⚠️ 未提交的敏感路径：…」 |
| FR-005 | 交付的 `files` 只含实际提交的文件；全被拦下时 `files: []`、`pushed: false`，任务仍 `succeeded` |
| FR-006 | 推送与 PR 逻辑不变；`blocked` 不参与 `pushed` / `prUrl` 的判定，全部被拦下时因无可提交文件自然不推送 |
| FR-007 | `src/git.ts` 导出 `hasCredential(line)`：匹配 `-----BEGIN [A-Z ]*PRIVATE KEY-----`、`AKIA[0-9A-Z]{16}`、`gh[pousr]_[A-Za-z0-9]{20,}`、`github_pat_[A-Za-z0-9_]{20,}`、`sk-[A-Za-z0-9]{20,}`（及其 `sk-proj-`/`sk-ant-` 变体）、`xox[baprs]-[A-Za-z0-9-]{10,}`、三段式 JWT（`eyJ` 开头、点分隔） |
| FR-008 | 内容扫描用 `git diff --cached -U0 --no-color --no-ext-diff --no-textconv` 只看新增行；diff 路径按 git 的引号/八进制转义还原，非 ASCII 文件名同样能对齐索引里的路径 |
| FR-009 | 读取索引内容失败时中止提交并返回错误，不提交未扫描的内容 |

## 4. 验收

1. 工作副本同时改动 `a.txt`，新增 `.env` 与 `.github/workflows/ci.yml`：`git show --name-only` 只含 `a.txt`，`blocked` 长度 2，`pushed` 语义不变
2. 只改动敏感文件：不产生新提交，`files: []`、`pushed: false`
3. 推送打开时远端分支同样只含 `a.txt`
4. 回执含「⚠️ 未提交的敏感路径：.env, .github/workflows/ci.yml」
5. 新增 `notes.txt`（私钥块）、`README.md`（30 位 `ghp_` token）与中文名文件（私钥块）：`blocked` 含这三份，`git show --name-only HEAD` 不含；同一提交里写一行等长普通串（`abcdefghijklmnopqrstuvwxyz012345`）的文件照常提交
6. 已提交文件里的私钥样例只在新增行命中时拦截：追加普通行后该文件照常提交，`blocked: []`
7. `tests/deliver.test.ts` 覆盖路径分类器、内容特征、混合改动、全拦截、推送、回执
8. `bun test` 与 `bunx tsc --noEmit` 通过

## 5. 非目标

- 扫描 agent 在交付前自行执行的 `git commit` 与推送命令（命令拦截属 014-worker-guard）
- 识别二进制文件（diff 读不到文本行时跳过）与历史提交里已经存在的凭据
- 删除工作副本里的敏感文件；只把它们留在未跟踪/未暂存状态
