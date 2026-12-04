/**
 * 群聊自动回复的成员白名单。
 *
 * 一旦这个群写过「某个成员」的发送规则，就只回复仍启用的那些人。
 * 还没有任何成员规则时保持原行为：@ 我的人都可以回复。
 */
export declare function groupSenderMayReply(chatName: string, senderName: string, rules: readonly {
    chatName: string;
    targetName: string;
    enabled: boolean;
}[]): boolean;
