import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { CliChannel } from "../src/channels/cli";

/** 本地通道只依赖 process.stdin：测试里换成可写的流，结束后还原 */
const realStdin = process.stdin;

function fakeStdin(): PassThrough {
  const stream = new PassThrough();
  Object.defineProperty(process, "stdin", { value: stream, configurable: true, writable: true });
  return stream;
}

afterEach(() => {
  Object.defineProperty(process, "stdin", { value: realStdin, configurable: true, writable: true });
});

describe("CliChannel", () => {
  // 流处于 flowing 模式（start 已挂 data 监听）时 write 同步派发 data，无需等真实时间
  test("按行投递，stop 之后同块剩余行丢弃", () => {
    const stdin = fakeStdin();
    const channel = new CliChannel("tester");
    const got: string[] = [];
    void channel.start((m) => {
      got.push(`${m.channel}:${m.userId}:${m.text}`);
      if (m.text === "quit") void channel.stop();
    });

    stdin.write("hi\nquit\nignored\n");

    expect(got).toEqual(["cli:tester:hi", "cli:tester:quit"]);
    stdin.destroy();
  });

  test("stop 之后新数据不再投递", async () => {
    const stdin = fakeStdin();
    const channel = new CliChannel("tester");
    const got: string[] = [];
    void channel.start((m) => {
      got.push(m.text);
    });

    stdin.write("a\n");
    await channel.stop();
    stdin.write("b\n");

    expect(got).toEqual(["a"]);
    stdin.destroy();
  });
});
