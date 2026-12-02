/**
 * 可以离开网关线程的纯任务：扫磁盘、扫进程内存、校验一把密钥。
 * 不打开网关正在用的数据库连接，也不写 keys.json。
 */
import { detectWechatAccounts } from '../config/detect.ts';
export interface DetectAccountsJob {
    accounts: ReturnType<typeof detectWechatAccounts>;
    total: number;
    install_dir?: string;
    version?: string;
}
export interface ScanImageKeyJob {
    ok: true;
    aesKey: string;
    xorKey: number;
    templatePath: string;
}
/** 在当前线程执行一个扫描任务。测试和线程起不来时走这里。 */
export declare function executeScan(name: string, args: unknown): Promise<unknown>;
