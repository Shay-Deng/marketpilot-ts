import { realpathSync } from "node:fs";
import path from "node:path";

// 路径围栏（design.md §权限 路径围栏）：先 path.resolve，再对父目录 realpath 解开符号链接，
// 结果必须以"沙箱根目录 + 分隔符"开头。只做字符串前缀判断会被 ../ 和符号链接绕过。

export class PathFenceError extends Error {
  override name = "PathFenceError";
}

// 返回围栏内的绝对路径；越界时抛 PathFenceError
export function fencePath(root: string, requested: string): string {
  const realRoot = realpathSync(root);
  const resolved = path.resolve(realRoot, requested);
  // 目标文件可能还不存在：对父目录做 realpath，再拼回文件名
  let parentReal: string;
  try {
    parentReal = realpathSync(path.dirname(resolved));
  } catch {
    throw new PathFenceError(`父目录不存在：${requested}`);
  }
  let target = path.join(parentReal, path.basename(resolved));
  // 目标本身是符号链接时也要解开
  try {
    target = realpathSync(target);
  } catch {
    // 文件还不存在，保持 target
  }
  if (target !== realRoot && !target.startsWith(realRoot + path.sep)) {
    throw new PathFenceError(`路径越界：${requested}`);
  }
  return target;
}
