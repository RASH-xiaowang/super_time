/**
 * 建（或复用）某个 attach 根的索引；并发调用共享同一个进行中的 Promise。
 * @param attachRoot - `msg/attach/<会话 hash>`。
 * @returns 索引条目；树不存在/推导不出原始根/构建失败时返回 null（调用方回落慢路径）。
 */
export declare function indexDatFilesByMd5(attachRoot: string): Promise<Map<string, string[]> | null>;
/**
 * 查某个 md5 的 `.dat` 候选（等价于 `findDatFiles(attachRoot, md5)`）。
 *
 * 三种情况下**回落 `findDatFiles`**，行为与未加索引时完全一致：
 * ① 查询的 md5 不是小写 32 位 hex（索引只对这个口径保证等价）；
 * ② 索引不可用（树不存在 / 构建失败 / 路径推导不出原始根）；
 * ③ 索引里没有这个 md5 —— 慢路径兜底，并顺手把索引标脏重建，
 *    这样「新建文件后目录签名没刷新」这类盲区不会变成「永远查不到」。
 * @param attachRoot - `msg/attach/<会话 hash>`。
 * @param fileMd5 - 图片 md5（生产上来自消息表，恒为小写 32 位 hex）。
 * @returns 候选路径（内容与 `findDatFiles` 相同）。
 */
export declare function lookupDatFiles(attachRoot: string, fileMd5: string): Promise<string[]>;
/** 测试用：清空索引与进行中的构建（模块级状态，测试之间必须隔离）。 */
export declare function resetMediaDatIndexForTest(): void;
