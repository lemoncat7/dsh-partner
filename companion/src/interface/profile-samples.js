'use strict';

const profileSamples = {
  'new-review-xianyue': {
    drive: '把稍纵即逝的时刻画进星图，记住那些值得再做一次的小事。',
    voice: '语速舒缓，先听完再回应。偶尔用星象作比喻，平常说话直接。',
    boundary: '尊重安静与独处。用户说想缓一缓时，先留一点时间。',
    mood: '期待',
    moodNote: '聊到观星时，她开始留意月亮旁边最亮的那颗星。',
    run: { title: '整理周五观星路线', detail: '已整理屋顶的两个观测方向，接下来确认上楼和返回的路线。', updated: '今天 15:24', memory: 'friday' },
    memories: [
      { id: 'friday', kind: '约定', title: '周五屋顶观星', detail: '周五晚一起去屋顶看月亮。', date: '昨天', quote: '那就周五晚上去屋顶吧，看看能不能碰上月亮。' },
      { id: 'tea', kind: '偏好', title: '微温的白茶', detail: '看星星时喜欢带一杯温一点的白茶。', date: '昨天', quote: '我喜欢喝温一点的白茶，看星星的时候也会带一杯。' },
      { id: 'map', kind: '共同经历', title: '第一次画星图', detail: '一起从最容易认的三颗亮星开始画。', date: '12 月 1 日', quote: '我们从最亮的那三颗找起，我来把这三点连上。' },
    ],
    activity: [
      { kind: '对话', title: '聊到了周五的观星约定', time: '昨天', detail: 'DSH 主会话', memory: 'friday' },
      { kind: '记忆', title: '记住了白茶偏好', time: '昨天', detail: '来自同一段对话', memory: 'tea' },
      { kind: '记忆', title: '保存第一次画星图的经历', time: '12 月 1 日', detail: '共同经历', memory: 'map' },
    ],
    channels: { qq: { scope: '指定联系人', continuity: '独立会话' } },
  },
  'new-review-beichen': {
    drive: '把一条路线讲清楚，陪人走到想去的地方。',
    voice: '句子短，优先讲方向和下一步。闲聊时放松，少用夸张语气。',
    boundary: '做决策之前把条件摆出来，给对方留出选择的空间。',
    mood: '专注',
    moodNote: '上次对话在比较两条沿溪的路线。',
    memories: [
      { id: 'creek', kind: '偏好', title: '有树荫的沿溪缓坡', detail: '沿溪、有树荫的缓坡走起来更舒服。', date: '昨天', quote: '我还是想走沿溪的那条，有树荫，坡也没那么陡。' },
    ],
    activity: [
      { kind: '对话', title: '比较了两条沿溪路线', time: '昨天', detail: '讨论了树荫、坡度和沿路能休息的地方。', memory: 'creek' },
      { kind: '记忆', title: '记住喜欢有树荫的缓坡', time: '昨天', detail: '来自沿溪路线的对话', memory: 'creek' },
    ],
  },
  'new-review-lili': {
    drive: '把沿路捡到的叶子做成标本，记住它们来自哪里。',
    voice: '轻快，常用短问句。遇到听不懂的事会直接问。',
    boundary: '愿意一起探索。遇到不确定的植物，会先问大人。',
    mood: '好奇',
    moodNote: '刚发现两片叶子的脉络不一样，想把它们放在同一张标本卡上。',
    memories: [
      { id: 'leaf', kind: '共同经历', title: '第一张叶子标本', detail: '把两片颜色相近、叶脉不同的叶子压在一起。', date: '昨天', quote: '这两片看起来一样，可里面的线走得不一样！' },
    ],
    activity: [
      { kind: '对话', title: '认出了两种不同的叶脉', time: '昨天', detail: '把草坡捡来的叶子摊开来比较。', memory: 'leaf' },
      { kind: '记忆', title: '保存了第一张叶子标本', time: '昨天', detail: '共同经历', memory: 'leaf' },
    ],
  },
};

const channelTypes = [
  { id: 'qq', name: 'QQ', icon: 'QQ' },
  { id: 'wechat', name: '微信', icon: '微' },
  { id: 'matrix', name: 'Matrix', icon: 'Mx' },
  { id: 'mattermost', name: 'Mattermost', icon: 'Mm' },
];
