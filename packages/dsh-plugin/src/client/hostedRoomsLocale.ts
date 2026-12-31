const strings = {
  'hostedRooms.title': ['Hosted rooms', '本机托管的房间'],
  'hostedRooms.description': [
    'Manage rooms and Spaces hosted on this node. Scheduling retirement notifies the owner to migrate within 7 days.',
    '管理由本机托管的房间与空间。安排卸任后会通知房主在 7 天内完成迁移。',
  ],
  'hostedRooms.count': ['{count} rooms', '{count} 个房间'],
  'hostedRooms.filter.label': ['Filter hosted rooms', '按托管状态筛选'],
  'hostedRooms.filter.all': ['All', '全部'],
  'hostedRooms.filterEmpty': ['No hosted rooms match this filter.', '当前筛选条件下没有托管房间。'],
  'hostedRooms.clearFilter': ['Show all', '显示全部'],
  'hostedRooms.copyId': ['Copy room ID', '复制房间 ID'],
  'hostedRooms.copyOwner': ['Copy owner ID', '复制所有者 ID'],
  'hostedRooms.retireTitle': ['Schedule retirement for “{name}”?', '为「{name}」安排卸任托管？'],
  'hostedRooms.empty': ['This node is not hosting any rooms.', '此节点尚未托管任何房间。'],
  'hostedRooms.loadFailed': [
    'Could not refresh the hosted room list. Try refreshing again.',
    '无法刷新托管房间列表，请重试。',
  ],
  'hostedRooms.active': ['Active', '托管中'],
  'hostedRooms.retiring': ['Retiring', '即将卸任'],
  'hostedRooms.archived': ['Read-only', '只读'],
  'hostedRooms.migrated': ['Migrated', '已迁移'],
  'hostedRooms.roomId': ['Room ID', '房间 ID'],
  'hostedRooms.members': ['Members', '成员'],
  'hostedRooms.deadline': ['Retirement deadline', '卸任时间'],
  'hostedRooms.destination': ['New room and host', '新房间及托管节点'],
  'hostedRooms.retire': ['Schedule retirement', '安排卸任'],
  'hostedRooms.retirementConfirm': [
    'Schedule retirement in 7 days? The room owner will be notified and can migrate it before the deadline. At the deadline, this room becomes read-only if it has not migrated.',
    '确定在 7 天后卸任托管？房间所有者将收到通知，可在期限前迁移房间。期限届满后，尚未迁移的房间将变为只读。',
  ],
  'hostedRooms.retirementScheduled': ['Retirement scheduled for {date}.', '已安排在 {date} 卸任。'],
  'hostedRooms.retirementFailed': [
    'Could not confirm retirement. Refresh to check the current status.',
    '无法确认卸任是否已安排，请刷新并查看当前状态。',
  ],
} as const

export const hostedRoomsLocale = (language: 0 | 1) =>
  Object.fromEntries(Object.entries(strings).map(([key, values]) => [key, values[language]]))
