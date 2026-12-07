const strings = {
  'conversations.activeCall': ['Back to call', '返回通话'],
  'conversations.title': ['Chats', '会话'],
  'conversations.search': ['Search chats', '搜索会话'],
  'conversations.direct': ['Direct message', '私聊'],
  'conversations.back': ['Back to chats', '返回会话'],
  'conversations.select': ['Choose a chat to get started', '选择一个会话开始聊天'],
  'conversations.none': ['No chats yet', '还没有会话'],
  'conversations.noMatches': ['No matching chats', '没有匹配的会话'],
  'conversations.noMessages': ['No messages yet', '暂无消息'],
  'conversations.attachment': ['Attachment', '附件'],
  'conversations.offline': ['Host unreachable', 'Host 无法连接'],
  'conversations.draft': ['Draft', '草稿'],
  'conversations.unread': ['Unread messages', '有未读消息'],
  'conversations.onboard': ['Pair with another node', '与另一节点配对'],
  'conversations.previewFailed': [
    'Could not refresh direct message previews.',
    '无法刷新私聊预览。',
  ],
  'conversations.tools': ['Chat actions', '会话操作'],
  'conversations.openChat': ['Open direct chat', '打开私聊'],
  'conversations.emptySelection': ['This chat is no longer in the list.', '此会话已不在列表中。'],
} as const

export const conversationLocale = (language: 0 | 1) =>
  Object.fromEntries(Object.entries(strings).map(([key, values]) => [key, values[language]]))
