// 连到本机 state/daemon.sock，或连到远端默认登录 shell 下的 `praxis daemon proxy` 的 stdio。
import { spawn } from "node:child_process";
import net from "node:net";
import { Duplex } from "node:stream";
import { attachRpc, type RpcClient } from "./rpc.js";

export const REMOTE_PROXY_COMMAND =
  'exec sh -c \'for f in "$HOME/.profile" "$HOME/.local/bin/env" "$HOME/.cargo/env"; do [ -r "$f" ] && . "$f" >/dev/null 2>&1; done; for d in "$HOME/.local/bin" "$HOME/.cargo/bin" /opt/homebrew/bin /home/linuxbrew/.linuxbrew/bin "$HOME/.linuxbrew/bin" /usr/local/bin; do case ":$PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PATH="$PATH:$d" ;; esac; done; export PATH; s="${SHELL:-/bin/sh}"; export SHELL="$s"; case "${s##*/}" in bash|zsh) exec "$s" -l -c "command -v praxis >/dev/null 2>&1 || exec \\"\\$SHELL\\" -i -c \\"exec praxis daemon proxy\\"; exec praxis daemon proxy" ;; *) exec "$s" -l -c "exec praxis daemon proxy" ;; esac\'';

export function sshProxyArgs(host: string): string[] {
  return ["-T", "--", host, REMOTE_PROXY_COMMAND];
}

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
  const child = spawn("ssh", sshProxyArgs(host), {
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (!child.stdin || !child.stdout) {
    child.kill();
    return Promise.reject(new Error("praxis-feishu: ssh stdio was not piped"));
  }
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.once("error", (err) => stream.destroy(err));
  return Promise.resolve(attachRpc(stream, () => child.kill()));
}
