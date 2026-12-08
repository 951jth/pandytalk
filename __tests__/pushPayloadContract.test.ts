import {
  parsePushPayload,
  toInitialChatInfo,
} from '../app/features/notification/utils/push'

describe('기존 서버 푸시 payload의 앱 호환성', () => {
  it('그룹 사진 알림의 문자열 필드와 seq를 기존 채팅 이동 정보로 해석한다', () => {
    const payload = parsePushPayload({
      id: 'contract-photo', chatId: 'contract-group', text: '설명', type: 'image',
      senderId: 'contract-sender', senderName: '보낸 사람', senderPicURL: 'profile.jpg',
      imageUrl: 'photo.jpg', createdAt: '1700000000000', pushType: 'chat', chatType: 'group',
      roomName: '우리 방', roomImage: 'room.jpg', lastSeq: '7',
    })
    expect(payload).toEqual({
      id: 'contract-photo', chatId: 'contract-group', text: '설명', type: 'image',
      senderId: 'contract-sender', senderName: '보낸 사람', senderPicURL: 'profile.jpg',
      imageUrl: 'photo.jpg', createdAt: 1700000000000, pushType: 'chat', chatType: 'group',
      roomName: '우리 방', roomImage: 'room.jpg', lastSeq: 7,
    })
    if (payload?.pushType !== 'chat') throw new Error('chat payload 필요')
    expect(toInitialChatInfo(payload)).toEqual({
      id: 'contract-group', type: 'group', title: '우리 방', image: 'room.jpg', lastSeq: 7,
    })
  })

  it('빈 선택 필드가 포함된 DM 알림도 발신자 기준으로 이동한다', () => {
    const payload = parsePushPayload({pushType: 'chat', id: 'm', chatId: 'dm',
      chatType: 'dm', senderId: 'sender', senderName: '발신자', senderPicURL: '',
      imageUrl: '', createdAt: '123', lastSeq: '8', type: '', text: ''})
    if (payload?.pushType !== 'chat') throw new Error('chat payload 필요')
    expect(toInitialChatInfo(payload)).toEqual({
      id: 'dm', type: 'dm', targetId: 'sender', title: '발신자', image: null, lastSeq: 8,
    })
  })

  it('공통 푸시 소비자의 승인 및 문의 유형은 유지된다', () => {
    expect(parsePushPayload({pushType: 'join_approve'})).toEqual({pushType: 'join_approve'})
    expect(parsePushPayload({pushType: 'admin_inquiry', inquiryId: 'inquiry-1'}))
      .toEqual({pushType: 'admin_inquiry', inquiryId: 'inquiry-1'})
  })
})
