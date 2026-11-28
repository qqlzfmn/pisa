import type { OpenPr } from "./github";
import { builtinPrompts, type PromptSet } from "./prompts";

/** diff 超过该长度截断：任务正文要进 SQLite，也要进 Worker 上下文 */
export const REVIEW_DIFF_MAX = 60_000;

/** 评审线程按 PR 归并；同一 PR 的不同 head 是同一线程的新版本 */
export function reviewThreadKey(repo: string, pr: number): string {
  return `github:${repo}:pull:${pr}:review`;
}

/** 事件键带 head SHA：同一版本只投递一次 */
export function reviewEventId(repo: string, pr: number, headSha: string): string {
  return `github:review:${repo}:${pr}:${headSha}`;
}

/** 围栏必须比 diff 里最长的反引号串更长，否则 diff 自带的代码块会提前闭合 */
function fenceFor(text: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

export function buildReviewPrompt(
  repo: string,
  pr: OpenPr,
  diff: string,
  prompts: PromptSet = builtinPrompts(),
): string {
  const patch =
    diff.length > REVIEW_DIFF_MAX
      ? `${diff.slice(0, REVIEW_DIFF_MAX)}\n\n（diff 过长，已截断 ${diff.length - REVIEW_DIFF_MAX} 字符；只评审以上内容）`
      : diff;
  return prompts.render("review", {
    repo,
    prNumber: pr.number,
    title: pr.title,
    baseRef: pr.baseRefName,
    head: pr.head,
    headSha: pr.headSha,
    url: pr.url,
    fence: fenceFor(patch),
    diff: patch || "（空）",
  });
}
