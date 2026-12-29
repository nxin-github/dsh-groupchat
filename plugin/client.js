/**
 * dsh-groupchat 的 Client 半：侧栏的「群聊」入口、主区域的群聊页、插件行的配置页。
 *
 * 格式是 ModuleLoader 懒加载；React 来自宿主的模块表；不写 JSX（没有构建步骤）。
 * 不要 import 任何 @deepseek-ai/dsh-client-* 包，不要动 document.body。
 * 颜色只用 --dsw-alias-* 主题变量；文案全部走 ctx.locale（zh、en 都是扁平字典）。
 * 页面只用相对 URL 调宿主：api/dsh-groupchat/state（每 2 秒轮询）、api/dsh-groupchat/message（POST）。
 * 用到的 DSH 接口及依据见 dsh-groupchat/README.md 的「确认过的 API」第 6、7 节。
 */
(function () {
  const PLUGIN_ID = '@nxin-github/dsh-groupchat'; // 必须等于 package.json 的 name：启动图按包名找这个工厂
  const NS = 'dsh-groupchat'; // 自己的文案命名空间，zh 和 en 都要给
  const PANEL_ID = 'groupchat'; // 侧栏入口的 id，同时是 main 面板的 key，两者必须相等
  const ROW_ID = 'dsh-groupchat'; // cordis.patch.yml 里那一行的 id，也是 Host 侧设置命名空间的名字
  const STYLE_ID = `${PLUGIN_ID}/groupchat.module.css`;
  const POLL_MS = 2000; // 需求 FR-32：消息和在线状态 2 秒内反映
  const MAX_TEXT_LENGTH = 4000; // relay 的上限
  /** 配置表单里的字段，顺序就是显示顺序（与 index.js 的 Config 一致） */
  const FIELDS = ['relayUrl', 'token', 'groupId', 'memberId', 'displayName', 'role', 'sessionId', 'humanName'];

  const STRINGS = {
    zh: {
      panel: '群聊',
      title: '群聊',
      groupList: '群列表',
      addGroup: '添加',
      noMessagesPreview: '还没有消息',
      groupActions: '群操作',
      menuLeave: '退群',
      menuDuty: '换值班会话…',
      menuInvite: '生成邀请码…',
      inviteTitle: '邀请别人进这个群',
      inviteHint: '发给要进群的人，TA 在群聊页「加入群」里填上即可。24 小时内有效，只能用一次。',
      inviteCopy: '复制',
      inviteCopied: '已复制 ✓',
      copyInviteCode: '复制邀请码',
      inviteLabel: '邀请码',
      invitePlaceholder: '向群里的人要一个',
      dutyTitle: '这个群的值班会话',
      dutyPick: '选一个开着的会话…',
      dutyNoSessions: '拿不到会话列表，请手填会话 id。',
      dutyChanged: '已更新这个群的值班会话',
      notConnectedShort: '未连上',
      copied: '已复制到剪贴板',
      copyFailed: '复制失败，请手动复制：{id}',
      copy: '复制群 id',
      close: '关闭',
      cancel: '取消',
      saving: '处理中…',
      groupNew: '新建群',
      groupJoin: '加入群',
      groupLeave: '退群',
      create: '创建',
      doJoin: '加入',
      dialogSave: '保存',
      aboutLabel: '我能帮什么（可选，一句话）',
      aboutPlaceholder: '例如：后端接口、数据库、部署；能查日志',
      notOnDuty: '未值班',
      onDuty: '值班中',
      offDuty: '值班会话没开着',
      onDutyTitle: '在值班：被 @ 时会唤醒它的值班会话',
      offDutyTitle: '没在值班：值班会话没开或没连上，@ 它的消息会暂存',
      groupNameLabel: '群名（可选）',
      groupNamePlaceholder: '例如：联调群',
      dutyLabel: '这个群在本机的值班会话 id（sessionId）',
      dutyHint: '别人在这个群里 @ 你时，醒的就是这个会话；它要在 DSH 里开着。',
      nickLabel: '在这个群里用的昵称（可选，留空用默认昵称）',
      nickPlaceholder: '例如：前端 DSH',
      created: '建群成功。右键群名 → 「生成邀请码」可以把人拉进来。',
      createdNotSaved: '群已经建好了（群 id：{id}），但这个 profile 不能从页面写插件配置：请到 Plugins → DSH 群聊 的配置页，把 {id} 加进 groups（值班会话 {session}）。先点“复制群 id”留存。',
      alreadyJoined: '本机已经在群 {id} 里了。',
      switchTo: '切到这个群',
      groupNotConnected: '配置里有这个群，但还没连上 relay：请检查群 id、relay 地址和网络；连上后会自动补齐。',
      diagnostics: '诊断（@本机 的处理记录）',
      diagnosticsEmpty: '还没有人 @ 过本机。这里只记录发给本机的 @ 的处理过程。',
      joined: '已加入群 {id}。',
      leftGroup: '已退出群「{name}」',
      confirmLeave: '退出「{name}」？群和消息都还在，只是本机不再收这个群的消息、也不会再被它唤醒。',
      noGroups: '本机还没加入任何群。点右上角「建群」或「入群」。',
      statusConnected: 'relay 已连接',
      statusConnecting: '正在连接 relay…',
      statusReconnecting: 'relay 重连中',
      pageUnavailable: '页面调不到宿主的接口：{error}',
      meShort: '我',
      loading: '正在读取群状态…',
      messageLabel: '消息',
      members: '成员（{count}）',
      human: '人',
      localTag: '本机',
      ownerTag: '群主',
      kick: '移出',
      kicking: '移出中…',
      kickTitle: '把 {nick} 移出这个群（只有群主能做）',
      kicked: '已把 {nick} 移出群',
      youWereKicked: '你已被移出「{name}」群。',
      noMembers: '还没有成员',
      replyChip: '回复 #{seq} {name}',
      attachFile: '发文件',
      fileTooBig: '文件超过 {mb} MB',
      fileBubble: '文件 · {size}',
      cancelReply: '取消回复',
      replyAction: '回复',
      budget: 'AI 互 @ 次数 {used}/{limit}',
      budgetTitle: '同一个话题里，AI 成员之间互相 @ 唤醒对方的次数上限（防止两个 AI 来回 @ 停不下来）。到上限就不再唤醒，等人来处理；人发的 @ 不计数、不限。',
      budgetReset: '重置',
      budgetResetTitle: '把这个话题的 AI 互 @ 计数清零，让 AI 可以继续互相唤醒',
      budgetResetting: '重置中…',
      budgetResetDone: '已重置：这个话题的 AI 互 @ 计数清零',
      budgetResetDoneShort: '已重置 ✓',
      processingQueued: '已交给本机值班会话，等待处理…',
      processing: '本机值班会话处理中…',
      newMessages: '有新消息',
      noMessages: '还没有消息。在输入框里发一句，或在会话里让 agent 用 group_send。',
      loadFailed: '刷新失败：{error}',
      mentionHint: 'Enter 发送 · Shift+Enter 换行 · 输入 @ 选成员',
      placeholder: '发消息，输入 @ 可以选成员',
      send: '发送',
      sending: '发送中…',
      sent: '已发送 #{seq}',
      sendFailed: '发送失败：{error}',
      emptyText: '消息内容不能为空',
      timeout: '请求超时，relay 没在 15 秒内回应',
      tooLong: '消息最多 {max} 个字',
      'config.nothingNeeded': '这个插件不需要配置：装好就能用。加群时填的昵称就是你在群里的名字。',
      'config.summary': '连接自建的群聊 relay：地址、群令牌、本机成员和值班会话。',
      'config.unavailable': '这个 profile 不能在界面里编辑配置，请改 cordis.patch.yml。',
      'config.sessionNotLive': '（没开着）',
    },
    en: {
      panel: 'Group chat',
      title: 'Group chat',
      groupList: 'Groups',
      addGroup: 'Add',
      noMessagesPreview: 'No messages yet',
      groupActions: 'Group actions',
      menuLeave: 'Leave group',
      menuDuty: 'Change duty session…',
      menuInvite: 'Create invite code…',
      inviteTitle: 'Invite someone to this group',
      inviteHint: 'Send it to the person; they enter it under Join group. Valid for 24 hours, single use.',
      inviteCopy: 'Copy',
      inviteCopied: 'Copied ✓',
      copyInviteCode: 'Copy invite code',
      inviteLabel: 'Invite code',
      invitePlaceholder: 'Ask a group member',
      dutyTitle: 'Duty session for this group',
      dutyPick: 'Pick an open session…',
      dutyNoSessions: 'Could not load sessions; enter the session id by hand.',
      dutyChanged: 'Duty session updated for this group',
      notConnectedShort: 'not connected',
      copied: 'Copied to clipboard',
      copyFailed: 'Copy failed, copy it by hand: {id}',
      copy: 'Copy group id',
      close: 'Close',
      cancel: 'Cancel',
      saving: 'Working…',
      groupNew: 'New group',
      groupJoin: 'Join group',
      groupLeave: 'Leave',
      create: 'Create',
      doJoin: 'Join',
      dialogSave: 'Save',
      aboutLabel: 'What I can help with (optional, one line)',
      aboutPlaceholder: 'e.g. backend APIs, database, deploys; can read logs',
      notOnDuty: 'not on duty',
      onDuty: 'on duty',
      offDuty: 'duty session not open',
      onDutyTitle: 'On duty: an @-mention wakes its duty session',
      offDutyTitle: 'Not on duty: duty session closed or not connected; @-mentions are stored',
      groupNameLabel: 'Group name (optional)',
      groupNamePlaceholder: 'e.g. Integration',
      dutyLabel: 'This group\'s duty session id on this device (sessionId)',
      dutyHint: 'This session wakes when someone @-mentions you in this group; keep it open in DSH.',
      nickLabel: 'Nick in this group (optional; defaults to your display name)',
      nickPlaceholder: 'e.g. Frontend DSH',
      created: 'Group created. Right-click it in the list and choose "Create invite code" to bring people in.',
      createdNotSaved: 'The group exists (id: {id}) but this profile cannot write plugin configuration from the page: add {id} to groups on the Plugins → DSH group chat configuration page (duty session {session}). Copy the id first.',
      alreadyJoined: 'This device is already in group {id}.',
      switchTo: 'Switch to this group',
      groupNotConnected: 'This group is configured but not connected to the relay yet: check the group id, relay address and network; it fills in once connected.',
      diagnostics: 'Diagnostics',
      diagnosticsEmpty: 'Nobody has @-mentioned this device yet. This log only traces @-mentions addressed to this device.',
      joined: 'Joined group {id}.',
      leftGroup: 'Left group "{name}"',
      confirmLeave: 'Leave group "{name}"? The group and its messages stay; this device just stops receiving and being woken by it.',
      noGroups: 'No groups yet. Use "New group" or "Join group" in the top bar.',
      statusConnected: 'Relay connected',
      statusConnecting: 'Connecting to relay…',
      statusReconnecting: 'Reconnecting to relay',
      pageUnavailable: 'This page cannot reach the host route: {error}',
      meShort: 'Me',
      loading: 'Loading the group…',
      messageLabel: 'Message',
      members: 'Members ({count})',
      human: 'human',
      localTag: 'this device',
      ownerTag: 'owner',
      kick: 'Remove',
      kicking: 'Removing…',
      kickTitle: 'Remove {nick} from this group (owner only)',
      kicked: '{nick} removed from the group',
      youWereKicked: 'You were removed from "{name}".',
      noMembers: 'No members yet',
      replyChip: 'Replying to #{seq} {name}',
      attachFile: 'Send file',
      fileTooBig: 'File exceeds {mb} MB',
      fileBubble: 'File · {size}',
      cancelReply: 'Cancel reply',
      replyAction: 'Reply',
      budget: 'AI ↔ AI @-wakes {used}/{limit}',
      budgetTitle: 'How many times AI members may @-wake each other within one thread (stops two AIs from @-ping-ponging forever). At the limit nobody is woken until a person steps in; @-mentions from people never count.',
      budgetReset: 'Reset',
      budgetResetTitle: 'Reset this thread\'s AI ↔ AI @-wake count so the AIs can keep waking each other',
      budgetResetting: 'Resetting…',
      budgetResetDone: 'Reset: the AI ↔ AI @-wake count for this thread is back to 0',
      budgetResetDoneShort: 'Reset ✓',
      processingQueued: 'Handed to this device\x27s duty session, waiting…',
      processing: 'This device\x27s duty session is working on it…',
      newMessages: 'New messages',
      noMessages: 'No messages yet. Type below, or have an agent use group_send in a session.',
      loadFailed: 'Refresh failed: {error}',
      mentionHint: 'Enter to send · Shift+Enter for a new line · Type @ to pick a member',
      placeholder: 'Type a message; type @ to pick a member',
      send: 'Send',
      sending: 'Sending…',
      sent: 'Sent #{seq}',
      sendFailed: 'Send failed: {error}',
      emptyText: 'The message is empty',
      timeout: 'Timed out: the relay did not answer within 15 seconds',
      tooLong: 'A message is at most {max} characters',
      'config.nothingNeeded': 'Nothing to configure: it works out of the box. The nickname you enter when joining is your name in that group.',
      'config.summary': 'Connects to a self-hosted chat relay: address, group token, this member and the duty session.',
      'config.unavailable': 'Configuration cannot be edited in this profile; edit cordis.patch.yml instead.',
      'config.sessionNotLive': ' (not open)',
    },
  };

  // 只用主题变量，不写死颜色；类名带 dsgc- 前缀避免和别的插件撞名
  const CSS = `
.dsgc-root{box-sizing:border-box;display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;padding-top:var(--dsh-frame-top-clearance, 0px);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.5;position:relative}
.dsgc-spacer{flex:1}
.dsgc-header{display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.dsgc-header h2{margin:0;font-size:16px;font-weight:600}
.dsgc-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsgc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);vertical-align:middle}
.dsgc-dot-on{background:var(--dsw-alias-state-success-primary)}
.dsgc-dot-warn{background:var(--dsw-alias-state-warn-primary)}
.dsgc-meta{font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.dsgc-error{color:var(--dsw-alias-state-error-primary)}
.dsgc-body{display:flex;flex:1;min-height:0}
.dsgc-main{display:flex;flex:1;min-width:0;flex-direction:column;min-height:0}
.dsgc-listwrap{position:relative;display:flex;flex:1;min-height:0}
.dsgc-list{flex:1;min-height:0;overflow:auto;padding:12px 16px}
.dsgc-new{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);font:inherit;font-size:12px;padding:4px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);cursor:pointer}
.dsgc-empty{margin:40px auto;max-width:420px;text-align:center;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));font-size:13px}
.dsgc-empty-sm{margin:12px 8px;font-size:12px}
.dsgc-row{display:flex;gap:10px;margin:0 0 10px;align-items:flex-start}
.dsgc-row-me{flex-direction:row-reverse}
.dsgc-avatar{flex:0 0 28px;width:28px;height:28px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1)}
.dsgc-avatar-agent{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);border-color:transparent}
.dsgc-bubble{max-width:78%;min-width:0}
.dsgc-row-me .dsgc-bubble{display:flex;flex-direction:column;align-items:flex-end}
.dsgc-msghead{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:2px;font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.dsgc-msghead b{font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsgc-row-me .dsgc-msghead{justify-content:flex-end}
.dsgc-text.dsgc-text-md{white-space:normal}
.dsgc-text-md table{border-collapse:collapse;margin:8px 0;font-size:13px;display:block;max-width:100%;overflow-x:auto}
.dsgc-text-md th,.dsgc-text-md td{border:1px solid var(--dsw-alias-border-l2);padding:4px 10px;text-align:left}
.dsgc-text-md th{background:var(--dsw-alias-bg-layer-2)}
.dsgc-text-md pre{max-width:100%;overflow-x:auto;margin:8px 0;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2)}
.dsgc-text-md code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
.dsgc-text-md p{margin:6px 0}
.dsgc-text-md p:first-child{margin-top:0}
.dsgc-text-md p:last-child{margin-bottom:0}
.dsgc-text-md ul,.dsgc-text-md ol{margin:6px 0;padding-left:22px}
.dsgc-text-md h1,.dsgc-text-md h2,.dsgc-text-md h3,.dsgc-text-md h4{font-size:14px;font-weight:700;margin:10px 0 4px}
.dsgc-attach{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:8px;cursor:pointer;color:var(--dsw-alias-label-secondary);flex:none}
.dsgc-attach:hover{background:var(--dsw-alias-bg-layer-2)}
.dsgc-attach input{display:none}
.dsgc-file{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:inherit;text-decoration:none;margin:4px 0}
.dsgc-file:hover{border-color:var(--dsw-alias-label-primary)}
.dsgc-file-size{color:var(--dsw-alias-label-secondary);font-size:12px}
.dsgc-text{margin:0;padding:7px 11px;border-radius:10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);white-space:pre-wrap;word-break:break-word}
.dsgc-row-me .dsgc-text{background:var(--dsw-alias-bg-layer-2)}
.dsgc-mention{color:var(--dsw-alias-brand-primary);font-weight:600}
.dsgc-reply-quote{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:360px;color:var(--dsw-alias-label-secondary)}
.dsgc-reply{display:inline-flex;gap:4px;align-items:center;margin-bottom:3px;padding:2px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.dsgc-system{margin:6px 0;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.dsgc-processing{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));font-style:italic}
.dsgc-actions{display:flex;gap:8px;margin-top:2px;opacity:0;transition:opacity .12s}
.dsgc-row:hover .dsgc-actions,.dsgc-row:focus-within .dsgc-actions{opacity:1}
.dsgc-linkbtn{padding:0;border:0;background:none;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));font:inherit;font-size:12px;cursor:pointer}
.dsgc-linkbtn:hover{color:var(--dsw-alias-brand-primary)}
.dsgc-side{flex:0 0 220px;border-left:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);overflow:auto;padding:10px 12px}
.dsgc-textarea{resize:vertical;min-height:48px;padding:8px 10px;font:inherit}
.dsgc-member-about{display:block;font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsgc-member-offduty{font-size:11px;color:var(--dsw-alias-state-warn-primary);white-space:nowrap}
.dsgc-member-local{margin-left:6px;font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.dsgc-kick{font-size:12px;padding:0 6px;color:var(--dsw-alias-state-error-primary)}
.dsgc-diag{margin-top:12px;font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.dsgc-diag summary{cursor:pointer}
.dsgc-diag-body{margin:6px 0 0;padding:8px;max-height:240px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.5}
.dsgc-side h3{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);text-transform:none}
.dsgc-member{display:flex;align-items:center;gap:8px;padding:5px 0;font-size:13px}
.dsgc-member .dsgc-avatar{flex-basis:22px;width:22px;height:22px;font-size:11px}
.dsgc-member-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsgc-member-state{font-size:11px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));display:inline-flex;align-items:center;gap:4px}
.dsgc-budget{display:inline-flex;align-items:center;gap:6px}
.dsgc-budget-reset{height:22px;padding:0 8px;font-size:12px;font-weight:600;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary)}
.dsgc-budget-reset:hover{background:var(--dsw-alias-bg-layer-3)}
.dsgc-budget-reset-done{color:var(--dsw-alias-state-success-primary)}
.dsgc-budget-reset:disabled{color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));cursor:default}
.dsgc-tag{white-space:nowrap;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsgc-composer{position:relative;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);padding:8px 16px 10px}
.dsgc-candidates{position:absolute;left:16px;right:16px;bottom:100%;margin-bottom:4px;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-overlay);display:flex;flex-direction:column}
.dsgc-candidate{display:flex;align-items:center;gap:8px;padding:6px 10px;border:0;border-radius:8px;background:none;text-align:left;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}
.dsgc-candidate:hover,.dsgc-candidate:focus,.dsgc-candidate-active{background:var(--dsw-alias-bg-layer-2)}
.dsgc-inputrow{display:flex;gap:8px;align-items:flex-end}
.dsgc-input{flex:1;box-sizing:border-box;min-height:40px;max-height:160px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;resize:vertical;border-color:var(--dsw-alias-border-l2)}
.dsgc-input:focus,.dsgc-button:focus-visible,.dsgc-candidate:focus-visible,.dsgc-linkbtn:focus-visible,.dsgc-new:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsgc-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:38px;padding:0 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-weight:600;font-size:13px;cursor:pointer;transition:transform .1s,background .15s}
.dsgc-button:active{transform:scale(.97)}
select.dsgc-input{appearance:auto}
.dsgc-button:disabled{opacity:.6;cursor:default}
.dsgc-chip{display:inline-flex;align-items:center;gap:6px;margin:0 0 6px;padding:2px 4px 2px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsgc-invite-code{display:flex;align-items:center;justify-content:center;gap:12px}
.dsgc-invite-code-text{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:700;letter-spacing:2px;padding:14px 20px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.dsgc-hint{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.dsgc-grouplist{display:flex;flex-direction:column;flex:0 0 272px;min-width:0;border-right:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.dsgc-grouplist-head{display:flex;flex-direction:column;gap:12px;padding:18px 16px 12px}
.dsgc-grouplist-head h3{margin:0;font-size:17px;font-weight:700;color:var(--dsw-alias-label-primary)}
.dsgc-grouplist-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.dsgc-grouplist-actions .dsgc-button{height:36px;padding:0 10px;font-size:13px;gap:6px}
.dsgc-button-primary{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.dsgc-button-primary:hover{filter:brightness(1.08)}
.dsgc-grouplist-items{flex:1;min-height:0;overflow:auto;padding:4px 8px 8px}
.dsgc-groupitem{position:relative;display:grid;grid-template-columns:1fr auto;gap:10px;align-items:center;width:100%;box-sizing:border-box;padding:8px;border:0;border-radius:10px;background:none;text-align:left;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer}
.dsgc-groupitem:hover,.dsgc-groupitem:focus-visible{background:var(--dsw-alias-bg-layer-2);outline:none}
.dsgc-groupitem-active{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary)}
.dsgc-groupitem-name{display:block;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.dsgc-groupitem-preview{display:block;margin-top:2px;font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.dsgc-groupitem-main{min-width:0}
.dsgc-groupitem-meta{font-size:11px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));align-self:start;margin-top:4px}
.dsgc-groupitem-more{position:absolute;right:2px;bottom:4px;padding:2px 6px;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));font:inherit;font-size:14px;cursor:pointer;opacity:0}
.dsgc-groupitem:hover .dsgc-groupitem-more,.dsgc-groupitem-more:focus-visible{opacity:1}
.dsgc-groupitem-more:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsgc-root .dsgc-menu{position:fixed;z-index:1000;min-width:184px;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-overlay);box-shadow:var(--dsw-elevation-prominent);display:flex;flex-direction:column;gap:1px}
.dsgc-root .dsgc-menu button{display:flex;align-items:center;gap:8px;height:28px;padding:0 10px;border:0;border-radius:5px;background:none;text-align:left;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.dsgc-root .dsgc-menu button svg{width:14px;height:14px;color:var(--dsw-alias-label-secondary)}
.dsgc-root .dsgc-menu button:hover,.dsgc-root .dsgc-menu button:focus-visible{background:var(--dsw-alias-bg-layer-2);outline:none}
.dsgc-root .dsgc-menu .dsgc-menu-danger{color:var(--dsw-alias-state-error-primary)}
.dsgc-root .dsgc-menu .dsgc-menu-danger svg{color:inherit}
.dsgc-root .dsgc-menu .dsgc-menu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l1)}
.dsgc-overlay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-overlay);z-index:10}
.dsgc-dialog{box-sizing:border-box;width:min(520px,92%);padding:16px 20px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:none}
.dsgc-dialog-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
.dsgc-dialog-head h3{margin:0;font-size:15px;font-weight:600}
.dsgc-form{display:flex;flex-direction:column;gap:12px}
.dsgc-field{display:flex;flex-direction:column;gap:4px;max-width:560px}
.dsgc-field-label{font-size:13px;color:var(--dsw-alias-label-primary)}
.dsgc-field-hint{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.dsgc-form-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.dsgc-card{box-sizing:border-box;max-width:720px;margin:24px auto;padding:20px 24px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dsgc-title{margin:0 0 8px;font-size:18px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary)}
.dsgc-note{margin:0;color:var(--dsw-alias-label-secondary)}
`;

  /**
   * 插入本插件的样式表。标上 data-plugin，模块系统在插件卸载或替换时会删掉它；
   * 这里再返回一个清理函数，挂在 ctx.effect 下双保险。
   */
  function installStyles() {
    if (typeof document === 'undefined') return () => {};
    // 热更新后要换掉旧样式：同 id 的 <style> 直接覆盖内容，而不是“已存在就跳过”
    // （否则页面代码是新的、样式还是旧的，布局会错乱）
    const selector = `style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`;
    const existing = document.querySelector(selector);
    if (existing) {
      if (existing.textContent !== CSS) existing.textContent = CSS;
      return () => {};
    }
    const tag = document.createElement('style');
    tag.dataset.plugin = PLUGIN_ID;
    tag.dataset.pluginCss = STYLE_ID;
    tag.textContent = CSS;
    document.head.appendChild(tag);
    return () => {
      tag.remove();
    };
  }

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pad = (n) => String(n).padStart(2, '0');
  /** HH:mm；不是今天则带月日。 */
  function formatTime(ms) {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '';
    const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const now = new Date();
    return date.toDateString() === now.toDateString() ? hm : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
  }
  const initialOf = (name) => (name ? [...name.trim()][0] ?? '?' : '?');


  /** 输入框末尾正在输入的 @：返回 { from, query }，没有则 null。 */
  function mentionQuery(draft) {
    const m = /(^|[\s(（])@([^@\n]*)$/.exec(draft);
    return m ? { from: draft.length - m[2].length - 1, query: m[2] } : null;
  }

  window.__ModuleLoader__.load({
    id: PLUGIN_ID,
    factory(require) {
      const React = require('react');
      const h = React.createElement;
      const { useState, useEffect, useRef, useCallback, useMemo } = React;
      // 复用 DSH 会话页的 Markdown 渲染（加粗/列表/表格/代码块）；primitives 是外壳提供的模块，拿不到就退回纯文本
      let MarkdownText = null;
      try {
        MarkdownText = require('@deepseek-ai/dsh-client-ui-primitives')?.MarkdownText ?? null;
      } catch {
        MarkdownText = null;
      }
      const MD_LABELS = {
        code: { copyLabel: '复制', copiedLabel: '已复制', toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '不换行' } },
        footnotes: '脚注',
      };
      // 有 Markdown 标记才走渲染器；普通短句仍用纯文本（更快、也保留原来的样式）
      const MD_RE = /(^|\n)\s*(#{1,6} |[-*] |\d+\. |\|)|\*\*[^*]+\*\*|\x60[^\x60]+\x60|^[>-] |\n\s*\n/;
      const looksLikeMarkdown = (text) => typeof text === 'string' && MD_RE.test(text);

      function PlusIcon({ size = 16 }) {
        return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', 'aria-hidden': true }, h('path', { d: 'M12 5v14M5 12h14' }));
      }
      function JoinIcon({ size = 16 }) {
        return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M15 3h4a2 2 0 0 1 2 2v4M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }));
      }
      function InviteIcon() {
        return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }), h('circle', { cx: 9, cy: 7, r: 4 }), h('path', { d: 'M19 8v6M22 11h-6' }));
      }
      function DutyIcon() {
        return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('rect', { x: 3, y: 4, width: 18, height: 14, rx: 2 }), h('path', { d: 'M8 21h8M12 18v3' }));
      }
      function LeaveIcon() {
        return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9' }));
      }
      /** 复制图标（线性，跟随主题色）。 */
      function CopyIcon({ size = 14 }) {
        return h(
          'svg',
          { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
          h('path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }),
        );
      }

      /** 侧栏入口的图标：侧栏自己画按钮和文字，这里只给一个跟随主题色的线性图标。 */
      function GroupChatIcon({ size = 16 }) {
        return h(
          'svg',
          {
            viewBox: '0 0 24 24',
            width: size,
            height: size,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
          },
          h('path', {
            d: 'M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4.5 3.5v-3.5A2.5 2.5 0 0 1 4 13.5z',
          }),
          h('path', { d: 'M8 9h8M8 12h5' }),
        );
      }

      function Avatar({ name, agent, small }) {
        return h(
          'span',
          { className: `dsgc-avatar${agent ? ' dsgc-avatar-agent' : ''}`, style: small ? { flexBasis: 22, width: 22, height: 22 } : undefined, 'aria-hidden': true },
          initialOf(name),
        );
      }

      function StatusDot({ status }) {
        return h('span', {
          className: `dsgc-dot${status === 'connected' ? ' dsgc-dot-on' : status === 'reconnecting' ? ' dsgc-dot-warn' : ''}`,
        });
      }

      /** 消息头里 @昵称 高亮用的正则，按成员名缓存（每条消息每次渲染都重建太浪费）。 */
      const mentionReCache = new Map();
      const mentionRegex = (names) => {
        const key = names.join('\u0000');
        let re = mentionReCache.get(key);
        if (!re) {
          re = names.length ? new RegExp(`(${names.map((n) => `@${escapeRe(n)}`).join('|')})`) : null;
          mentionReCache.set(key, re);
        }
        return re;
      };

      /** 把消息文本按 @昵称 切开，命中成员昵称的片段加高亮。 */
      const formatSize = (n) => (!Number.isFinite(n) ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
      /** 身份存储诊断：一行，让用户和我都能看出持久化有没有生效 */
      function identityLine(d) {
        if (!d) return '';
        if (d.error) return `身份存储异常：${String(d.error).split('\n')[0]}`;
        if (d.store === 'pending') return '身份存储：正在初始化…';
        if (d.store === 'none') return '身份存储：不可用（身份和群密钥只在内存里，重启会丢）';
        const kp = d.identity?.keypair ? '密钥对✓' : '密钥对✗';
        return `身份存储：${d.store === 'file' ? '文件' : 'DSH storage'} · ${kp} · 群密钥 ${d.groupKeys?.length ?? 0} 个${d.file ? ` · ${d.file}` : ''}`;
      }
      function renderText(text, memberNames) {
        const sorted = [...memberNames].filter(Boolean).sort((a, b) => b.length - a.length);
        const re = mentionRegex(sorted);
        if (!re || typeof text !== 'string') return text;
        return text.split(re).map((part, i) => (part.startsWith('@') && re.test(part) ? h('span', { key: i, className: 'dsgc-mention' }, part) : part));
      }

      /**
       * 一条消息。`mine` = 本机这个人（humanId）发的，右对齐；`localMemberId` 用来给本机 agent 成员加“本机”标签。
       * 用 React.memo 包起来，输入框打字时不会重渲染整条消息流。
       */
      const Message = React.memo(function Message({ message, memberNames, mine, myHumanName, localMemberId, parent: parentInfo, processingState, text, onReply }) {
        if (message.system) return h('p', { className: 'dsgc-system' }, `${message.text} · ${formatTime(message.createdAt)}`);
        const mineHere = message.senderId === mine;
        const senderName = mineHere ? myHumanName : message.senderName ?? message.senderId ?? '?';
        const parent = parentInfo ?? null;
        // 引用显示原话（截断），比只显示编号好认
        const quoted = parent?.text ? String(parent.text).replace(/\s+/g, ' ').trim() : '';
        const quote = quoted.length > 40 ? quoted.slice(0, 40) + '…' : quoted;
        return h(
          'div',
          { className: `dsgc-row${mineHere ? ' dsgc-row-me' : ''}`, 'data-seq': message.seq },
          h(Avatar, { name: senderName, agent: !mineHere }),
          h(
            'div',
            { className: 'dsgc-bubble' },
            h(
              'div',
              { className: 'dsgc-msghead' },
              h('b', null, senderName),
              !mineHere && message.senderId === localMemberId ? h('span', { className: 'dsgc-tag' }, text('localTag')) : null,
              h('span', null, formatTime(message.createdAt)),
            ),
            message.replyTo
              ? h('span', { className: 'dsgc-reply', title: quoted }, [parent?.name ?? '?', quote ? h('span', { className: 'dsgc-reply-quote' }, `：${quote}`) : null])
              : null,
            message.file
              ? h(
                  'a',
                  { className: 'dsgc-file', href: `api/dsh-groupchat/file?group=${encodeURIComponent(message.group ?? '')}&seq=${message.seq}`, download: true, onClick: (event) => event.stopPropagation() },
                  h('span', { className: 'dsgc-file-icon' }, '📄'),
                  h('span', { className: 'dsgc-file-name' }, message.text ?? 'file'),
                  h('span', { className: 'dsgc-file-size' }, text('fileBubble', { size: formatSize(message.file.size) })),
                )
              : message.senderKind === 'agent' && MarkdownText && looksLikeMarkdown(message.text)
              ? h('div', { className: 'dsgc-text dsgc-text-md' }, h(MarkdownText, { text: message.text, labels: MD_LABELS }))
              : h('p', { className: 'dsgc-text' }, renderText(message.text, memberNames)),
            processingState ? h('p', { className: 'dsgc-processing' }, processingState === 'queued' ? text('processingQueued') : text('processing')) : null,
            mineHere ? null : h('div', { className: 'dsgc-actions' }, h('button', { className: 'dsgc-linkbtn', type: 'button', onClick: () => onReply(message.seq, senderName) }, text('replyAction'))),
          ),
        );
      });

      /** 草稿和回复状态存在 sessionStorage 里：切到别的面板再回来不丢。键带本机成员 id + 群 id，换身份/换群不串。 */
      function draftStore(storageKey) {
        const read = () => {
          try {
            return JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
          } catch {
            return null;
          }
        };
        const write = (value) => {
          try {
            if (value === null) sessionStorage.removeItem(storageKey);
            else sessionStorage.setItem(storageKey, JSON.stringify(value));
          } catch {
            // 存不了就算了（隐私模式、配额满）
          }
        };
        return { read, write };
      }

      /** 把文本写进剪贴板；没有 clipboard API 或被拒绝时返回 false（调用方提示手动复制）。 */
      async function copyText(textValue) {
        try {
          await navigator.clipboard.writeText(textValue);
          return true;
        } catch {
          return false;
        }
      }
      /** 群 id 规范化：去掉空白、转小写（relay 生成的是 6 位小写）。 */
      const normalizeGroupId = (value) => String(value ?? '').replace(/\s+/g, '').toLowerCase();

      /**
       * 主区域的群聊页（多群）：顶栏（群切换、建群/入群/退群、连接状态、当前群的预算）、消息流、成员列表、输入框。
       * 当前群由 ?group= 指定；每 2 秒从宿主拉一次。页面只能用相对 URL 调宿主。
       */
      function GroupChatPage({ t }) {
        const text = typeof t === 'function' ? t : (key, params = {}) => (STRINGS.zh[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
        const [state, setState] = useState(null);
        const [loadError, setLoadError] = useState(null);
        const [current, setCurrent] = useState(null); // 当前群 id（null = 用服务端默认）
        const [drafts, setDrafts] = useState({}); // groupId -> 草稿
        const [replyTo, setReplyTo] = useState(null); // { group, seq, name }
        const [sending, setSending] = useState(false);
        const [notice, setNotice] = useState(null); // { kind: 'ok' | 'error', text }
        const [mentionOpen, setMentionOpen] = useState(false);
        const [activeIndex, setActiveIndex] = useState(0);
        const [newBelow, setNewBelow] = useState(false);
        const [dialog, setDialog] = useState(null); // 'create' | 'join' | 'leave' | null
        const [dialogForm, setDialogForm] = useState({});
        const [dialogBusy, setDialogBusy] = useState(false);
        const [dialogResult, setDialogResult] = useState(null); // { kind, text, copy?: string, switchTo?: string }
        const dialogRef = useRef(null);
        const [menu, setMenu] = useState(null); // { kind: 'group', x, y, groupId }
        const [copiedId, setCopiedId] = useState('');
        const [resetting, setResetting] = useState(false);
        const [kicking, setKicking] = useState(null);
        const [sessions, setSessions] = useState(null); // null = 还没加载
        const [resetDone, setResetDone] = useState(false); // 刚复制的群 id，按钮上短暂显示“已复制”
        // 对话框打开时把焦点移进去（只做一次；不能放在 ref 回调里，React 每次渲染都会重调 ref 回调，会把光标从输入框抢走）
        useEffect(() => {
          if (!dialog) return;
          const el = dialogRef.current;
          if (!el) return;
          const first = el.querySelector('input, textarea, button');
          (first ?? el).focus();
        }, [dialog]);
        const copyWithFeedback = useCallback(async (id) => {
          const ok = await copyText(id);
          if (ok) {
            setCopiedId(id);
            setTimeout(() => setCopiedId((cur) => (cur === id ? '' : cur)), 2000);
          }
          return ok;
        }, []);
        const listRef = useRef(null);
        const stickRef = useRef(true); // 用户是否贴在底部
        const groupId = state?.id ?? null; // 服务端当前返回的群
        const shownGroup = current ?? groupId; // 用户选中的群（切换立刻生效）
        const draft = drafts[groupId ?? ''] ?? '';
        const draftRef = useRef('');
        draftRef.current = draft;

        const storageKey = `dsh-groupchat:draft:${state?.me?.memberId ?? ''}:${groupId ?? ''}`;
        const store = useMemo(() => draftStore(storageKey), [storageKey]);
        const setDraft = useCallback(
          (value) => setDrafts((prev) => ({ ...prev, [groupId ?? '']: value })),
          [groupId],
        );

        // 会话列表：给「新建群 / 加入群 / 换值班会话」的值班会话下拉用
        useEffect(() => {
          let alive = true;
          const loadSessions = () => void fetch('api/dsh-groupchat/sessions').then((r) => r.json()).then((b) => alive && setSessions(Array.isArray(b?.sessions) ? b.sessions : [])).catch(() => alive && setSessions([]));
          void loadSessions();
          const timer = setInterval(loadSessions, 60000); // 面板可能开很久，会话开关会变
          return () => {
            alive = false;
            clearInterval(timer);
          };
        }, []);

        // 挂载 / 切群时恢复那个群的草稿和回复状态
        useEffect(() => {
          if (!state?.me?.memberId || !groupId) return;
          const saved = store.read();
          if (!saved) return;
          if (typeof saved.draft === 'string' && saved.draft && !draftRef.current) setDraft(saved.draft);
          if (saved.replyTo?.seq) setReplyTo(saved.replyTo);
          else setReplyTo(null);
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [store]);

        useEffect(() => {
          store.write(draft || replyTo ? { draft, replyTo } : null);
        }, [draft, replyTo, store]);

        // 每次切群都重建 load；effect 用自己的 AbortController 取消上一轮在飞的请求，避免旧群的响应覆盖新群
        const load = useCallback(async (signal) => {
          const group = current ?? stateRef.current?.id ?? null;
          try {
            const response = await fetch(`api/dsh-groupchat/state${group ? `?group=${encodeURIComponent(group)}` : ''}`, { signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            if (!signal?.aborted) {
              setState(body);
              setLoadError(null);
            }
          } catch (err) {
            if (err?.name === 'AbortError') return;
            if (!signal?.aborted) setLoadError(err?.name === 'TimeoutError' ? text('timeout') : (err?.message ?? String(err)));
          }
        }, [current, text]);
        const stateRef = useRef(null);
        stateRef.current = state;

        useEffect(() => {
          const controller = new AbortController();
          void load(controller.signal);
          const timer = setInterval(() => void load(controller.signal), POLL_MS);
          return () => {
            controller.abort();
            clearInterval(timer);
          };
        }, [load]);

        // 菜单打开时：点别处或按 Escape 关闭
        useEffect(() => {
          if (!menu) return;
          const close = () => setMenu(null);
          const onKey = (event) => { if (event.key === 'Escape') close(); };
          window.addEventListener('click', close);
          window.addEventListener('keydown', onKey);
          return () => {
            window.removeEventListener('click', close);
            window.removeEventListener('keydown', onKey);
          };
        }, [menu]);
        // 成功的通知几秒后自动消失；失败的一直留着
        useEffect(() => {
          if (notice?.kind !== 'ok' || notice?.sticky) return;
          const timer = setTimeout(() => setNotice(null), 4000);
          return () => clearTimeout(timer);
        }, [notice]);

        const me = state?.me ?? {};
        const members = useMemo(() => (state?.members ?? []).filter((m) => m.kind !== 'human'), [state?.members]);
        const memberNames = useMemo(() => members.map((m) => m.nick), [members]);
        const processingOf = useMemo(() => new Map((state?.wakes ?? []).map((w) => [w.seq, w.state])), [state?.wakes]);
        const lastThread = useMemo(() => {
          const list = state?.messages ?? [];
          for (let i = list.length - 1; i >= 0; i -= 1) if (!list[i].system) return list[i].threadId;
          return null;
        }, [state?.messages]);
        const budget = lastThread ? state?.budgets?.[lastThread] : null;
        const wakeLimit = state?.wakeLimit ?? 6;
        const messages = state?.messages ?? [];
        const groups = state?.groups ?? [];
        // 每个群的最后一条消息预览：当前群从 messages 取，其它群记下最近一次看到的那条
        const lastMessageRef = useRef(new Map());
        if (groupId && messages.length) lastMessageRef.current.set(groupId, messages.at(-1));
        const lastMessageOf = lastMessageRef.current;

        // 贴着底部时自动跟到最新；用户往上翻了就只提示
        useEffect(() => {
          const el = listRef.current;
          if (!el) return;
          stickRef.current = true;
          el.scrollTop = el.scrollHeight;
          setNewBelow(false);
        }, [groupId]);

        useEffect(() => {
          const el = listRef.current;
          if (!el) return;
          if (stickRef.current) {
            el.scrollTop = el.scrollHeight;
            setNewBelow(false);
          } else if (messages.length) setNewBelow(true);
        }, [messages.length]);

        // 群主移出成员
        const kick = async (m) => {
          if (!groupId) return;
          setKicking(m.id);
          try {
            const response = await fetch('api/dsh-groupchat/kick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ group: groupId, member: m.id }), signal: AbortSignal.timeout(15_000) });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
            setNotice({ kind: 'ok', text: text('kicked', { nick: m.nick }) });
            void load(new AbortController().signal);
          } catch (err) {
            setNotice({ kind: 'error', text: err?.message ?? String(err) });
          } finally {
            setKicking(null);
          }
        };
        // 被群主移出：当前群从列表消失时提示一句
        const knownGroupsRef = useRef(new Set());
        useEffect(() => {
          const now = new Set((state?.groups ?? []).map((g) => g.id));
          const gone = [...knownGroupsRef.current].filter((id) => !now.has(id));
          if (gone.length) {
            const name = lastMessageRef.current.get(gone[0])?.name ?? gone[0];
            setNotice({ kind: 'info', sticky: true, text: text('youWereKicked', { name }) });
          }
          knownGroupsRef.current = now;
        }, [state?.groups]);
        // 重置当前话题的 AI 互 @ 计数
        const resetBudget = async () => {
          if (!groupId || !lastThread) return;
          setResetting(true);
          try {
            const response = await fetch('api/dsh-groupchat/reset-wake', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ group: groupId, threadId: lastThread }), signal: AbortSignal.timeout(15_000) });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
            setNotice({ kind: 'ok', text: text('budgetResetDone') });
            setResetDone(true);
            setTimeout(() => setResetDone(false), 2000);
            void load(new AbortController().signal);
          } catch (err) {
            setNotice({ kind: 'error', text: err?.name === 'TimeoutError' ? text('timeout') : (err?.message ?? String(err)) });
          } finally {
            setResetting(false);
          }
        };
        // 打开「生成邀请码」对话框就自动生成，不需要再点按钮
        useEffect(() => {
          if (dialog === 'invite' && !dialogResult && !dialogBusy) void runDialog();
        }, [dialog, dialogResult, dialogBusy]);

        const scrollToLatest = () => {
          const el = listRef.current;
          if (el) el.scrollTop = el.scrollHeight;
          stickRef.current = true;
          setNewBelow(false);
        };

        const query = mentionQuery(draft);
        const candidates = query
          ? members.filter((m) => m.id !== me.memberId && (m.nick ?? '').toLowerCase().startsWith(query.query.toLowerCase())).slice(0, 6)
          : [];
        const showCandidates = mentionOpen && query !== null && candidates.length > 0;
        const picked = Math.min(activeIndex, candidates.length - 1);

        const insertMention = (name) => {
          if (!query) return;
          setDraft(`${draft.slice(0, query.from)}@${name} `);
          setMentionOpen(false);
          setActiveIndex(0);
        };

        const senderOf = useMemo(() => new Map((state?.messages ?? []).map((m) => [m.id, { name: m.senderName ?? m.senderId, text: m.text }])), [state?.messages]);
        const onReply = useCallback((seq, name) => setReplyTo({ group: shownGroup, seq, name }), [shownGroup]);

        /** 页面发文件：直接把二进制体交给 Host（Host 负责加密、上传、发消息）。 */
        const uploadFile = useCallback(
          async (file) => {
            if (!groupId || !file) return;
            if (file.size > 10 * 1024 * 1024) {
              setNotice({ kind: 'error', text: text('fileTooBig', { mb: 10 }) });
              return;
            }
            setSending(true);
            try {
              const response = await fetch(`api/dsh-groupchat/file?group=${encodeURIComponent(groupId)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, signal: AbortSignal.timeout(120_000) });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
              setNotice({ kind: 'ok', text: text('sent', { seq: result.seq }) });
              setReplyTo(null);
              stickRef.current = true;
              void load(new AbortController().signal);
            } catch (err) {
              setNotice({ kind: 'error', text: text('sendFailed', { error: err?.name === 'TimeoutError' ? text('timeout') : (err?.message ?? String(err)) }) });
            } finally {
              setSending(false);
            }
          },
          [groupId, text, load],
        );
        const send = useCallback(
          async (body) => {
            setSending(true);
            try {
              const response = await fetch('api/dsh-groupchat/message', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ...body, group: groupId }),
                signal: AbortSignal.timeout(15_000),
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
              setNotice({ kind: 'ok', text: text('sent', { seq: result.seq }) });
              // 只在用户没在这期间继续打字时才清空
              if (draftRef.current.trim() === body.text) setDraft('');
              setReplyTo(null);
              stickRef.current = true;
              void load(new AbortController().signal); // 不等下一次轮询，立刻把新消息拉回来
            } catch (err) {
              setNotice({ kind: 'error', text: text('sendFailed', { error: err?.name === 'TimeoutError' ? text('timeout') : (err?.message ?? String(err)) }) });
            } finally {
              setSending(false);
            }
          },
          [text, load, groupId, setDraft],
        );

        const submit = () => {
          if (sending) return;
          const body = draft.trim();
          if (!body) return setNotice({ kind: 'error', text: text('emptyText') });
          if (body.length > MAX_TEXT_LENGTH) return setNotice({ kind: 'error', text: text('tooLong', { max: MAX_TEXT_LENGTH }) });
          void send({
            text: body,
            replyTo: replyTo && replyTo.group === groupId ? `m${replyTo.seq}` : null,
            clientId: `dsh-groupchat:page:${Date.now()}:${Math.random().toString(16).slice(2)}`,
          });
        };

        const onDraftKey = (event) => {
          if (showCandidates && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            setActiveIndex((event.key === 'ArrowDown' ? picked + 1 : picked - 1 + candidates.length) % candidates.length);
            event.preventDefault();
            return;
          }
          if (event.key === 'Escape' && mentionOpen) {
            setMentionOpen(false);
            event.preventDefault();
            return;
          }
          if ((event.key === 'Enter' || event.key === 'Tab') && showCandidates && !event.shiftKey) {
            // 候选打开时 Enter / Tab 是“选中候选”，不是发送
            insertMention(candidates[picked].nick);
            event.preventDefault();
            return;
          }
          if (event.key === 'Tab') return; // 没有候选时让 Tab 正常移动焦点
          // Enter 发送、Shift+Enter 换行；输入法合成中（isComposing 或 keyCode 229）的 Enter 不算
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
            event.preventDefault();
            submit();
          }
        };

        // ---------- 建群 / 入群 / 退群 ----------
        const openDialog = (kind) => {
          setDialog(kind);
          const current = state?.groups?.find((g) => g.id === state?.id);
          setDialogForm({ sessionId: current?.sessionId ?? state?.groups?.[0]?.sessionId ?? '', name: '', groupId: '', nick: dialog === 'duty' ? current?.nick ?? '' : '', about: dialog === 'duty' ? current?.about ?? '' : '', invite: '' });
          setDialogResult(null);
        };
        const runDialog = async () => {
          setDialogBusy(true);
          setDialogResult(null);
          const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
          try {
            if (dialog === 'leave') {
              const response = await post('api/dsh-groupchat/leave', { groupId });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
              setDialog(null);
              setReplyTo(null);
              setCurrent(null);
              setNotice({ kind: 'ok', text: text('leftGroup', { name: state.name ?? groupId }) });
              return;
            }
            if (dialog === 'create') {
              const response = await post('api/dsh-groupchat/groups', { name: dialogForm.name?.trim() || undefined, sessionId: dialogForm.sessionId?.trim(), nick: dialogForm.nick?.trim() || undefined , about: dialogForm.about?.trim() || undefined });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) {
                // 群已经在 relay 上建好、只是写不进配置（501）：把群 id 留给用户
                if (response.status === 501 && result?.group?.id) {
                  await copyWithFeedback(result.group.id);
                  setDialog(null);
                  setNotice({ kind: 'error', sticky: true, text: text('createdNotSaved', { id: result.group.id, session: result.group.sessionId }) });
                  return;
                }
                throw new Error(result?.error ?? `HTTP ${response.status}`);
              }
              setReplyTo(null);
              setCurrent(result.group.id); // 新群的数据由 effect（依赖 current）立刻拉
              // 建好就直接给出一个邀请码，方便马上拉人
              const invited = await post('api/dsh-groupchat/invite', { group: result.group.id }).then((r) => r.json().catch(() => ({}))).catch(() => ({}));
              if (invited?.code) {
                setDialogResult({ kind: 'ok', invite: { group: result.group.id, code: invited.code } });
                setDialog('invite');
                return;
              }
              setNotice({ kind: 'ok', sticky: true, text: text('created', { id: result.group.id }) });
              return;
            }
            if (dialog === 'duty') {
              const response = await post('api/dsh-groupchat/join', { groupId, sessionId: dialogForm.sessionId?.trim(), nick: dialogForm.nick?.trim() || undefined, about: dialogForm.about?.trim() || undefined, update: true });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
              setDialog(null);
              setNotice({ kind: 'ok', text: text('dutyChanged') });
              return;
            }
            // 入群只凭邀请码（群由邀请码决定）；群 id 只用于“已在群里”的提示
            const groupId2 = normalizeGroupId(dialogForm.groupId);
            if (dialog === 'invite') {
              const response = await post('api/dsh-groupchat/invite', { group: groupId });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result?.error ?? `HTTP ${response.status}`);
              setDialogResult({ kind: 'ok', invite: { group: groupId, code: result.code, expiresAt: result.expiresAt } });
              return;
            }
            const response = await post('api/dsh-groupchat/join', { groupId: groupId2, sessionId: dialogForm.sessionId?.trim(), nick: dialogForm.nick?.trim() || undefined, invite: dialogForm.invite?.trim() || undefined, about: dialogForm.about?.trim() || undefined });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
              if (response.status === 409) {
                // 本机已经在这个群：给“切到这个群”
                const conflictId = result?.group?.id ?? groupId2;
                if (!conflictId) throw new Error(result?.error ?? `HTTP ${response.status}`);
                setDialogResult({ kind: 'info', text: text('alreadyJoined', { id: conflictId }), switchTo: conflictId });
                return;
              }
              throw new Error(result?.error ?? `HTTP ${response.status}`);
            }
            setDialog(null);
            setCurrent(result.group.id);
            setNotice({ kind: 'ok', text: text('joined', { id: result.group.id }) });
          } catch (err) {
            setDialogResult({ kind: 'error', text: err?.name === 'TimeoutError' ? text('timeout') : (err?.message ?? String(err)) });
          } finally {
            setDialogBusy(false);
          }
        };

        if (!state && !loadError) {
          return h('div', { className: 'dsgc-root' }, h('div', { className: 'dsgc-card', role: 'status' }, h('h2', { className: 'dsgc-title' }, text('title')), h('p', { className: 'dsgc-note' }, text('loading'))));
        }
        if (loadError && !state) {
          return h(
            'div',
            { className: 'dsgc-root' },
            h('div', { className: 'dsgc-card' }, h('h2', { className: 'dsgc-title' }, text('title')), h('p', { className: 'dsgc-note dsgc-error' }, text('pageUnavailable', { error: loadError }))),
          );
        }

        const status = state?.status ?? 'connecting';
        const statusKey = status === 'connected' ? 'statusConnected' : status === 'reconnecting' ? 'statusReconnecting' : 'statusConnecting';
        const myHumanName = me.humanName ?? text('meShort');
        const budgetUsed = budget?.wakeCount ?? 0;
        const budgetLimit = budget?.wakeLimit || wakeLimit;
        // 值班会话下拉：列出 DSH 的会话（开着的在前）；拿不到列表时退回手填 id
        const dutySelect = () => {
          const list = [...(sessions ?? [])].sort((a, b) => (b.live ? 1 : 0) - (a.live ? 1 : 0));
          const current = dialogForm.sessionId ?? '';
          const known = list.some((x) => x.id === current);
          return h(
            'label',
            { className: 'dsgc-field', key: 'sessionId' },
            h('span', { className: 'dsgc-field-label' }, text('dutyLabel')),
            list.length
              ? h('select', { className: 'dsgc-input', value: current, disabled: dialogBusy, 'aria-invalid': !!current && !list.find((x) => x.id === current)?.live, onChange: (event) => setDialogForm({ ...dialogForm, sessionId: event.target.value }) },
                  !known ? h('option', { value: current }, current ? `⚠ ${current}${text('config.sessionNotLive')}` : text('dutyPick')) : null,
                  list.map((x) => h('option', { key: x.id, value: x.id }, `${x.live ? '' : '⚠ '}${x.title || x.id}${x.live ? '' : text('config.sessionNotLive')}`)),
                )
              : h('input', { className: 'dsgc-input', value: current, placeholder: 'session-…', disabled: dialogBusy, autoComplete: 'off', spellCheck: false, onChange: (event) => setDialogForm({ ...dialogForm, sessionId: event.target.value }) }),
            sessions && sessions.length === 0 ? h('p', { className: 'dsgc-field-hint' }, text('dutyNoSessions')) : null,
          );
        };
        const candidateId = 'dsgc-mention-candidates';
        const aboutField = () =>
          h(
            'label',
            { className: 'dsgc-field', key: 'about' },
            h('span', { className: 'dsgc-field-label' }, text('aboutLabel')),
            h('textarea', {
              className: 'dsgc-input dsgc-textarea',
              value: dialogForm.about ?? '',
              rows: 2,
              maxLength: 200,
              disabled: dialogBusy,
              placeholder: text('aboutPlaceholder'),
              onChange: (event) => setDialogForm({ ...dialogForm, about: event.target.value }),
            }),
          );
        const field = (key, label, props = {}) =>
          h(
            'label',
            { className: 'dsgc-field', key },
            h('span', { className: 'dsgc-field-label' }, label),
            h('input', {
              className: 'dsgc-input',
              value: dialogForm[key] ?? '',
              disabled: dialogBusy,
              onChange: (event) => setDialogForm({ ...dialogForm, [key]: event.target.value }),
              ...props,
            }),
          );

        return h(
          'div',
          { className: 'dsgc-root' },
          h(
            'header',
            { className: 'dsgc-header' },
            h('h2', null, state?.name ?? (groupId ? groupId : text('title'))),
            h('span', { className: 'dsgc-spacer' }),
            status !== 'connected'
              ? h('span', { className: 'dsgc-meta dsgc-error', role: 'status' }, text(statusKey))
              : (() => {
                  const dutyLive = state?.groups?.find((g) => g.id === state?.id)?.dutyLive;
                  if (dutyLive === undefined) return null;
                  return h('span', { className: 'dsgc-status', role: 'status', title: dutyLive ? text('onDutyTitle') : text('offDutyTitle') }, h(StatusDot, { status: dutyLive ? 'connected' : 'reconnecting' }), dutyLive ? text('onDuty') : text('offDuty'));
                })(),
            h(
              'span',
              { className: 'dsgc-tag dsgc-budget', title: text('budgetTitle') },
              text('budget', { used: budgetUsed, limit: budgetLimit }),
              lastThread && state?.joined !== false
                ? h('button', { className: `dsgc-budget-reset${resetDone ? ' dsgc-budget-reset-done' : ''}`, type: 'button', disabled: resetting, title: text('budgetResetTitle'), onClick: () => void resetBudget() }, resetting ? text('budgetResetting') : resetDone ? text('budgetResetDoneShort') : text('budgetReset'))
                : null,
            ),
            state?.error ? h('span', { className: 'dsgc-meta dsgc-error' }, state.error) : null,
            loadError && state ? h('span', { className: 'dsgc-meta dsgc-error' }, text('loadFailed', { error: loadError })) : null,
          ),
          h(
            'div',
            { className: 'dsgc-body' },
            // 左侧群列表：头部是显眼的「新建群 / 加入群」，每行右键或“⋯”有菜单（复制群 id / 退群）
            h(
              'nav',
              { className: 'dsgc-grouplist', 'aria-label': text('groupList') },
              h(
                'div',
                { className: 'dsgc-grouplist-head' },
                h('h3', null, text('title')),
                h(
                  'div',
                  { className: 'dsgc-grouplist-actions', role: 'group', 'aria-label': text('addGroup') },
                  h('button', { className: 'dsgc-button dsgc-button-primary', type: 'button', onClick: () => openDialog('create') }, h(PlusIcon, { size: 16 }), text('groupNew')),
                  h('button', { className: 'dsgc-button', type: 'button', onClick: () => openDialog('join') }, h(JoinIcon, { size: 16 }), text('groupJoin')),
                ),
              ),
              h(
                'div',
                { className: 'dsgc-grouplist-items', role: 'list' },
                groups.length
                  ? groups.map((g) => {
                      const preview = g.joined === false ? text('notConnectedShort') : (lastMessageOf.get(g.id)?.text ?? text('noMessagesPreview'));
                      const when = lastMessageOf.get(g.id)?.createdAt;
                      return h(
                        'div',
                        { key: g.id, role: 'listitem', className: 'dsgc-groupitem-wrap' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: `dsgc-groupitem${g.id === shownGroup ? ' dsgc-groupitem-active' : ''}`,
                            'aria-current': g.id === shownGroup ? 'true' : undefined,
                            title: g.joined === false ? text('groupNotConnected') : undefined,
                            onClick: () => {
                              setReplyTo(null);
                              setNewBelow(false);
                              setCurrent(g.id);
                            },
                            onContextMenu: (event) => {
                              event.preventDefault();
                              setMenu({ kind: 'group', x: event.clientX, y: event.clientY, groupId: g.id });
                            },
                          },
                          h(
                            'span',
                            { className: 'dsgc-groupitem-main' },
                            h('span', { className: 'dsgc-groupitem-name' }, g.name ?? g.id),
                            h('span', { className: 'dsgc-groupitem-preview' }, preview),
                          ),
                          when ? h('span', { className: 'dsgc-groupitem-meta' }, formatTime(when)) : null,
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsgc-groupitem-more',
                            'aria-label': `${text('groupActions')}：${g.name ?? g.id}`,
                            'aria-haspopup': 'menu',
                            onClick: (event) => {
                              event.stopPropagation();
                              const rect = event.currentTarget.getBoundingClientRect();
                              setMenu({ kind: 'group', x: rect.left - 150, y: rect.bottom + 2, groupId: g.id });
                            },
                          },
                          '⋯',
                        ),
                      );
                    })
                  : h('p', { className: 'dsgc-empty dsgc-empty-sm' }, text('noGroups')),
              ),
            ),
            h(
              'main',
              { className: 'dsgc-main' },
              h(
                'div',
                { className: 'dsgc-listwrap' },
                h(
                  'div',
                  {
                    className: 'dsgc-list',
                    role: 'log',
                    'aria-live': 'polite',
                    ref: listRef,
                    onScroll: (event) => {
                      const el = event.currentTarget;
                      stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
                      if (stickRef.current) setNewBelow(false);
                    },
                  },
                  !groupId
                    ? h('p', { className: 'dsgc-empty' }, text('noGroups'))
                    : state?.joined === false
                      ? h('p', { className: 'dsgc-empty', role: 'status' }, text('groupNotConnected'))
                    : messages.length
                      ? messages.map((m) =>
                          h(Message, {
                            key: m.id ?? m.seq,
                            message: m,
                            memberNames,
                            mine: me.humanId ?? null,
                            myHumanName,
                            localMemberId: me.memberId ?? null,
                            parent: m.replyTo ? senderOf.get(m.replyTo) ?? null : undefined,
                            processingState: processingOf.get(m.seq),
                            text,
                            onReply,
                          }),
                        )
                      : h('p', { className: 'dsgc-empty' }, text('noMessages')),
                ),
                newBelow ? h('button', { className: 'dsgc-new', type: 'button', onClick: scrollToLatest }, text('newMessages')) : null,
              ),
              h(
                'div',
                { className: 'dsgc-composer' },
                showCandidates
                  ? h(
                      'div',
                      { className: 'dsgc-candidates', id: candidateId, role: 'listbox' },
                      candidates.map((m, i) =>
                        h(
                          'button',
                          {
                            key: m.id,
                            className: `dsgc-candidate${i === picked ? ' dsgc-candidate-active' : ''}`,
                            type: 'button',
                            role: 'option',
                            'aria-selected': i === picked,
                            id: `${candidateId}-${m.id}`,
                            onMouseDown: (event) => event.preventDefault(), // 不让按钮抢走输入框焦点
                            onClick: () => insertMention(m.nick),
                          },
                          h(Avatar, { name: m.nick, agent: true, small: true }),
                          h('span', { className: 'dsgc-member-name' }, m.nick),
                          !m.online ? h('span', { className: 'dsgc-member-offduty' }, text('notOnDuty')) : null,
                          h('span', { className: 'dsgc-member-state' }, h(StatusDot, { status: m.online ? 'connected' : 'reconnecting' })),
                        ),
                      ),
                    )
                  : null,
                replyTo && replyTo.group === groupId
                  ? h(
                      'div',
                      { className: 'dsgc-chip' },
                      text('replyChip', { seq: replyTo.seq, name: replyTo.name }),
                      h('button', { className: 'dsgc-linkbtn', type: 'button', 'aria-label': text('cancelReply'), title: text('cancelReply'), onClick: () => setReplyTo(null) }, '×'),
                    )
                  : null,
                h(
                  'div',
                  { className: 'dsgc-inputrow' },
                  h('textarea', {
                    className: 'dsgc-input',
                    rows: 2,
                    value: draft,
                    maxLength: MAX_TEXT_LENGTH,
                    placeholder: text('placeholder'),
                    'aria-label': text('messageLabel'),
                    'aria-expanded': showCandidates,
                    'aria-controls': showCandidates ? candidateId : undefined,
                    'aria-autocomplete': 'list',
                    'aria-activedescendant': showCandidates ? `${candidateId}-${candidates[picked].id}` : undefined,
                    disabled: !groupId,
                    onChange: (event) => {
                      setDraft(event.target.value);
                      setMentionOpen(true);
                      setActiveIndex(0);
                    },
                    onKeyDown: onDraftKey,
                  }),
                  h('label', { className: 'dsgc-attach', title: text('attachFile'), 'aria-label': text('attachFile') },
                    h('input', { type: 'file', disabled: sending || !groupId, onChange: (event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void uploadFile(file); } }),
                    '📎',
                  ),
                  h('button', { className: 'dsgc-button', type: 'button', disabled: sending || !groupId || !draft.trim(), onClick: submit }, sending ? text('sending') : text('send')),
                ),
                h(
                  'p',
                  { className: `dsgc-hint${notice?.kind === 'error' ? ' dsgc-error' : ''}`, role: 'status', 'aria-live': 'polite' },
                  notice?.text ?? (groupId ? text('mentionHint') : text('noGroups')),
                ),
              ),
            ),
            h(
              'aside',
              { className: 'dsgc-side' },
              h('h3', null, text('members', { count: members.length })),
              members.length
                ? members.map((m) =>
                    h(
                      'div',
                      { key: m.id, className: 'dsgc-member' },
                      h(Avatar, { name: m.nick, agent: true, small: true }),
                      h('span', { className: 'dsgc-member-name', title: m.about ? `${m.nick}：${m.about}` : m.nick }, m.nick, m.id === me.memberId ? h('span', { className: 'dsgc-member-local' }, text('localTag')) : null, m.about ? h('span', { className: 'dsgc-member-about' }, m.about) : null),
                      m.owner ? h('span', { className: 'dsgc-tag' }, text('ownerTag')) : null,
                      state?.owner === me.memberId && m.id !== me.memberId && m.kind !== 'human' ? h('button', { className: 'dsgc-linkbtn dsgc-kick', type: 'button', disabled: kicking === m.id, title: text('kickTitle', { nick: m.nick }), onClick: () => void kick(m) }, kicking === m.id ? text('kicking') : text('kick')) : null,
                      !m.online ? h('span', { className: 'dsgc-member-offduty', title: text('offDutyTitle') }, text('notOnDuty')) : null,
                      h('span', { className: 'dsgc-member-state', title: m.online ? text('onDutyTitle') : text('offDutyTitle') }, h(StatusDot, { status: m.online ? 'connected' : 'reconnecting' })),
                    ),
                  )
                : h('p', { className: 'dsgc-meta' }, text('noMembers')),
              h(
                'details',
                { className: 'dsgc-diag' },
                h('summary', null, text('diagnostics')),
                h(
                  'pre',
                  { className: 'dsgc-diag-body', role: 'log', 'aria-live': 'off' },
                  [identityLine(state?.identityDiag), (state?.wakeTrace ?? []).length ? (state?.wakeTrace ?? []).join('\n') : text('diagnosticsEmpty')].filter(Boolean).join('\n'),
                ),
              ),
            ),
          ),
          menu
            ? h(
                'div',
                { className: 'dsgc-menu', role: 'menu', style: { position: 'fixed', left: Math.max(8, Math.min(menu.x, window.innerWidth - 220)), top: Math.max(8, Math.min(menu.y, window.innerHeight - 160)), margin: 0, transform: 'none', inset: 'auto' }, onClick: (event) => event.stopPropagation() },
                [
                      h('button', { key: 'invite', type: 'button', role: 'menuitem', onClick: () => { setMenu(null); if (menu.groupId !== shownGroup) setCurrent(menu.groupId); openDialog('invite'); } }, h(InviteIcon, null), text('menuInvite')),
                      h('button', { key: 'duty', type: 'button', role: 'menuitem', onClick: () => { setMenu(null); if (menu.groupId !== shownGroup) setCurrent(menu.groupId); openDialog('duty'); } }, h(DutyIcon, null), text('menuDuty')),
                      h('div', { key: 'sep', className: 'dsgc-menu-sep', role: 'separator' }),
                      h('button', { key: 'leave', type: 'button', role: 'menuitem', className: 'dsgc-menu-danger', onClick: () => { setMenu(null); if (menu.groupId !== shownGroup) setCurrent(menu.groupId); openDialog('leave'); } }, h(LeaveIcon, null), text('menuLeave')),
                    ],
              )
            : null,
          dialog
            ? h(
                'div',
                { className: 'dsgc-overlay', role: 'presentation' },
                h(
                  'div',
                  {
                    className: 'dsgc-dialog', style: dialog === 'invite' ? { width: 'min(640px, 92%)', maxWidth: '640px' } : undefined,
                    role: dialog === 'leave' ? 'alertdialog' : 'dialog',
                    'aria-modal': true,
                    'aria-labelledby': 'dsgc-dialog-title',
                    tabIndex: -1,
                    ref: dialogRef, // 聚焦由上面的 effect 在打开时做一次
                    onKeyDown: (event) => {
                      if (event.key !== 'Escape' || dialogBusy) return;
                      event.stopPropagation();
                      setDialog(null);
                    },
                  },
                  h(
                    'div',
                    { className: 'dsgc-dialog-head' },
                    h('h3', { id: 'dsgc-dialog-title' }, text(dialog === 'create' ? 'groupNew' : dialog === 'join' ? 'groupJoin' : dialog === 'duty' ? 'dutyTitle' : dialog === 'invite' ? 'inviteTitle' : 'groupLeave')),
                    h('button', { className: 'dsgc-linkbtn', type: 'button', 'aria-label': text(dialogResult?.kind === 'ok' ? 'close' : 'cancel'), disabled: dialogBusy, onClick: () => setDialog(null) }, '×'),
                  ),
                  dialog === 'leave'
                    ? h('p', { className: 'dsgc-note' }, text('confirmLeave', { name: state?.name ?? groupId }))
                    : dialog === 'invite'
                      ? dialogResult?.kind === 'ok'
                        ? h(
                            'div',
                            { className: 'dsgc-form' },
                            h(
                              'div',
                              { className: 'dsgc-invite-code' },
                              h('code', { className: 'dsgc-invite-code-text' }, dialogResult.invite.code),
                              h('button', { className: 'dsgc-button dsgc-button-primary dsgc-button-sm', type: 'button', 'aria-label': text('copyInviteCode'), style: { width: '72px', padding: '0', flex: '0 0 72px' }, onClick: () => void copyWithFeedback(dialogResult.invite.code) }, copiedId === dialogResult.invite.code ? text('inviteCopied') : text('inviteCopy')),
                            ),
                            h('p', { className: 'dsgc-hint', style: { fontSize: '12px', lineHeight: 1.6, margin: '10px 0 0', whiteSpace: 'nowrap' } }, text('inviteHint')),
                          )
                        : h('p', { className: 'dsgc-hint' }, text('saving'))
                      : dialog === 'duty'
                        ? h('div', { className: 'dsgc-form' }, dutySelect(), field('nick', text('nickLabel'), { placeholder: text('nickPlaceholder') }), aboutField())
                      : h(
                        'div',
                        { className: 'dsgc-form' },
                        dialog === 'create'
                          ? field('name', text('groupNameLabel'), { placeholder: text('groupNamePlaceholder') })
                          : field('invite', text('inviteLabel'), { placeholder: text('invitePlaceholder'), autoComplete: 'off', spellCheck: false, maxLength: 10 }),
                        dutySelect(),
                        h('p', { className: 'dsgc-hint' }, text('dutyHint')),
                        aboutField(),
                        field('nick', text('nickLabel'), { placeholder: text('nickPlaceholder') }),
                      ),
                  dialogResult
                    ? h('p', { className: `dsgc-hint${dialogResult.kind === 'error' ? ' dsgc-error' : ''}`, role: 'status' }, dialogResult.text)
                    : null,
                  dialog === 'invite'
                    ? null
                    : h(
                    'div',
                    { className: 'dsgc-form-actions' },
                    h('button', { className: 'dsgc-button', type: 'button', disabled: dialogBusy, onClick: () => setDialog(null) }, text(dialogResult?.kind === 'ok' || dialogResult?.kind === 'info' ? 'close' : 'cancel')),
                    dialogResult?.switchTo
                      ? h('button', { className: 'dsgc-button', type: 'button', onClick: () => { setCurrent(dialogResult.switchTo); setDialog(null); } }, text('switchTo'))
                      : dialogResult?.copy
                        ? h('button', { className: 'dsgc-button', type: 'button', onClick: () => void copyWithFeedback(dialogResult.copy).then((ok) => { if (!ok) setNotice({ kind: 'error', text: text('copyFailed', { id: dialogResult.copy }) }); }) }, copiedId === dialogResult.copy ? text('copied') : text('copy'))
                        : h('button', { className: 'dsgc-button', type: 'button', disabled: dialogBusy || (dialog !== 'leave' && dialog !== 'invite' && !(dialogForm.sessionId ?? '').trim()) || (dialog === 'join' && !(dialogForm.invite ?? '').trim()) || ((dialog === 'join' || dialog === 'create') && !(dialogForm.nick ?? '').trim()), onClick: () => void runDialog() }, dialogBusy ? text('saving') : text(dialog === 'create' ? 'create' : dialog === 'join' ? 'doJoin' : dialog === 'invite' ? 'inviteGenerate' : dialog === 'duty' ? 'dialogSave' : 'groupLeave')),
                  ),
                ),
              )
            : null,
        );
      }

      /**
       * 插件行自己的配置页（Plugins → DSH 群聊 → 「包含的组件」里点那一行标题打开）。
       * 三块：连接 / 这台电脑的身份 / 加入的群。值和保存动作由插件管理器页通过 props.form 给
       * （ConfigPageForm：state 快照 + mutate 写入）。保存不重启插件。
       */
      function RowConfigForm({ view, form, t }) {
        const text = typeof t === 'function' ? t : (key, params = {}) => STRINGS.zh[key] ?? key;
        if (view !== 'page') return text('config.summary');
        if (!form) return h('p', { className: 'dsgc-note' }, text('config.unavailable'));
        return h(RowConfigFields, { form, text });
      }

      const CONFIG_STRINGS = ['relayUrl', 'token', 'memberId', 'displayName', 'humanName'];

      function RowConfigFields({ form, text }) {
        // form 是插件管理器页给的 { state: 快照对象, mutate }：state 不是 store，直接当 props 读
        const snapshot = form.state;
        const value = snapshot?.value ?? {};
        const [drafts, setDrafts] = useState(null);
        const [status, setStatus] = useState(null); // { kind: 'saving' | 'ok' | 'error', text }
        const [test, setTest] = useState(null); // { kind, text }
        const [joinPick, setJoinPick] = useState('');
        const valueKey = JSON.stringify(value) + `:${snapshot?.revision}`;

        const initialDrafts = () => Object.fromEntries(CONFIG_STRINGS.map((k) => [k, typeof value[k] === 'string' ? value[k] : '']));
        // Host 的值变了（首次加载、别处改过、保存成功）就重置草稿
        useEffect(() => {
          setDrafts(initialDrafts());
          setStatus(null);
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [valueKey]);
        useEffect(() => {
          let alive = true;
          return () => {
            alive = false;
          };
        }, []);

        return h('p', { className: 'dsgc-note' }, text('config.nothingNeeded'));
      }

      return {
        inject: ['slots', 'locale'],
        apply(ctx) {
          ctx.effect(() => ctx.locale.register(NS, STRINGS), `${PLUGIN_ID}: dictionaries`);
          const t = ctx.locale.bind(NS);
          ctx.effect(() => installStyles(), `${PLUGIN_ID}: styles`);

          // slots.inject 的第一个参数是 slot 名：slot 声明后就执行，声明消失时自动注销
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, GroupChatPage),
          );
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: PANEL_ID, order: 50, label: () => t('panel'), locale: NS },
              GroupChatIcon,
            ),
          );
          // 插件行的配置页：键是 <包名>#<行 id>，行 id 就是 cordis.patch.yml 里的 id
          ctx.slots.inject('plugins.row.config', () =>
            ctx.slots.register(
              { name: 'plugins.row.config', key: `${PLUGIN_ID}#${ROW_ID}`, locale: NS },
              RowConfigForm,
            ),
          );
        },
      };
    },
  });
})();
