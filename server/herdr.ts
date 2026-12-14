// 连到本机 state/daemon.sock，或连到 `ssh -T HOST praxis daemon proxy` 的 stdio。
// 这里以前是 herdr CLI 的轮询适配层，那条路径已经去掉。
import { spawn } from "node:child_process";
import net from "node:net";
import { Duplex } from "node:stream";
import { attachRpc, type RpcClient } from "./rpc.js";

export interface PraxisLinkTarget {
  socketPath?: string;
  /** ssh 的目标主机。设置后走 stdio，不再用本机 socket。 */
  remote?: string;
}

export function openPraxisLink(target: PraxisLinkTarget): Promise<RpcClient> {
  if (target.remote) return openSsh(target.remote);
  if (!target.socketPath) return Promise.reject(new Error("praxis-feishu: missing daemon socket"));
  return openSocket(target.socketPath);
}

function openSocket(socketPath: string): Promise<RpcClient> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const onError = (err: Error): void => {
      socket.destroy();
      reject(err);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(attachRpc(socket));
    });
  });
}

function openSsh(host: string): Promise<RpcClient> {
  const child = spawn("ssh", ["-T", host, "praxis", "daemon", "proxy"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!child.stdin || !child.stdout) {
    child.kill();
    return Promise.reject(new Error("praxis-feishu: ssh stdio was not piped"));
  }
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  return Promise.resolve(attachRpc(stream, () => child.kill()));
}
