/**
 * GitHub Action 专用入口。
 *
 * 为什么不直接在 action.js 里判断「是不是主模块」：
 * runner 上的路径可能是软链接，import.meta.url 与 process.argv[1] 不一定相等，
 * 一旦不相等，脚本会静默退出（退出码 0），表现为「job 绿了但什么都没做」。
 * 所以拆出一个无条件执行的入口，action.yml 指向它，库文件保持无副作用。
 */

import { runAction } from './action.js';

const result = await runAction();
if (result.exitCode) process.exitCode = result.exitCode;
