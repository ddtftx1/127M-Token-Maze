/* ============================================================
 * js/settings.js
 * 设置管理模块
 * - 默认设置定义
 * - localStorage 读写（刷新后仍生效）
 * - 设置变更事件广播（供主循环 / UI 实时响应）
 * ============================================================ */
(function (global) {
  'use strict';

  // 全局命名空间（各模块共用，避免污染 window）
  var MG = global.MG = global.MG || {};

  /** localStorage 存储键 */
  var STORAGE_KEY = 'maze3d.settings.v1';
  /** 最佳记录 & 成就 存储键 */
  var RECORD_KEY = 'maze3d.records.v1';
  /**
   * 最佳记录表的结构版本（2026-11-15 难度体系重构）。
   * 2 = 简单 21×21 / 中等 31×31 / 困难 121×121；1 = 旧的 11×11 / 21×21 / 31×31。
   * 用户口径：难度相关存档**全部清空** —— 读盘发现版本不符就整份丢弃并删除该键，
   * 否则会出现"新简单（21×21）挂着旧简单（11×11）的成绩"这种错配。
   * 钱包 / 签到 / 设置与难度无关，不受影响（成就见下方 ACHIEVEMENTS 的注释）。
   */
  var RECORD_SCHEMA = 2;
  var ACHIEVE_KEY = 'maze3d.achievements.v1';

  /* ------------------------------------------------------------
   * 默认设置
   * ---------------------------------------------------------- */
  var DEFAULT_SETTINGS = {
    fov: 75,              // 视场角 60~110，默认 75
    invertYaw: false,     // 水平滑动视角翻转
    invertPitch: false,   // 垂直滑动视角翻转
    sensitivity: 1.0,     // 视角灵敏度 0.2~3
    moveSpeed: 1.0,       // 移动速度倍率 0.5~2
    quality: 'mid',       // 画质 low | mid | high
    shadows: false,       // 阴影开关
    /* 阴影质量（2026-11-28.1，用户口径：高画质下阴影边缘锯齿明显，要能调）：
       standard = 1024 阴影贴图（默认，与原行为一致）；high = 2048（更细，略耗性能）。
       低画质固定 512（由 main.js 的档位口径决定，不受本项影响 —— 低画质本来就不追求阴影质量）。 */
    shadowQuality: 'standard',
    fog: true,            // 雾效开关
    minimap: true,        // 小地图开关
    minimapCoins: false,  // 小地图显示全部金币位置（未探索用轮廓）
    minimapSize: 'auto',  // 小地图大小（BUG-062）：auto=按屏幕比例 | small | medium | large
    volume: 0.6,          // 音量 0~1
    sfx: true,            // 音效开关
    theme: 'tech',        // 色彩主题（叠加在明暗模式之上）：tech | dungeon | forest
    /* 明暗基础模式（2026-11-27 用户口径）：黑色 / 白色是**整体主题**的底座，
       theme（科技/地牢/森林）只是叠加在上面的色彩主题。
       - dark  = 现有深色底（默认，与历史版本观感完全一致，旧存档缺该字段时走它，无需迁移）
       - light = 浅色底（CSS 的 body[data-color-mode] + 3D 场景的 THEMES[theme].light 两处一起生效） */
    colorMode: 'dark',    // 明暗模式：dark（黑）| light（白）
    colorblind: false,    // 色盲友好模式
    ghostMode: 'ask',     // 幽灵对手：ask=询问 | always=总是启用 | never=从不启用
    autoPerformance: true, // 自动性能适配（低端机自动降画质）
    /* ── 2026-11-15 性能三件套的两个开关（用户逐项选定）── */
    perfMode: false,      // 性能模式（激进，默认关）：一键降级，聚合 quality→low + 关阴影 + 小地图降频 + 强制视距裁剪
    viewCull: false,      // 视距裁剪（默认关）：只绘制玩家附近的墙体；性能模式下**强制生效**但本字段不动
    /* ── 性能模式的"开启前值"备份（BUG-082，2026-11-28.2）──
       以前只存在内存 perfBackup 里，刷新页面后原值丢失，关闭开关只能恢复降级后的 low，
       与设置面板「关闭后恢复原设置」的承诺不符。现在随设置一起落盘；
       旧存档没有这两个字段 → 保持默认空值（等价于"没有备份"），无需迁移。
       '' / null = 当前没有备份（性能模式没开，或已正常关闭）。 */
    perfPrevQuality: '',  // 开性能模式前的画质：'' 无备份 | low | mid | high
    perfPrevShadows: null // 开性能模式前的阴影：null 无备份 | true | false
  };

  /** 当前设置（深拷贝默认值） */
  var settings = assign({}, DEFAULT_SETTINGS);

  /** 订阅者列表 */
  var listeners = [];

  /** 简易对象浅拷贝 */
  function assign(target) {
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src) continue;
      for (var k in src) {
        if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = src[k];
      }
    }
    return target;
  }

  /** 数值钳制 */
  function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }

  /* ------------------------------------------------------------
   * 读写 localStorage（失败时静默降级）
   * ---------------------------------------------------------- */
  function safeGet(key) {
    return storeGet(key);
  }
  function safeSet(key, value) {
    return storeSet(key, value);
  }

  /** 从 localStorage 加载设置 */
  function loadSettings() {
    var raw = safeGet(STORAGE_KEY);
    if (raw) {
      try {
        var parsed = JSON.parse(raw);
        mergeValidated(parsed);
      } catch (e) {
        console.warn('[settings] 解析失败，使用默认设置', e);
        /* BUG-078：坏档原文另存一份（`maze3d.settings.v1.corrupt`），**不写默认值覆盖**。
           以前这里虽然也没写盘，但下一次任意 set() 就会把默认值整份盖掉 ——
           有了备份至少还能人工捞回来（玩家可在设置面板导出存档）。 */
        if (MG.Storage) MG.Storage.backupCorrupt(STORAGE_KEY, raw);
      }
    }
    // 自动性能适配：低端设备首次进入时自动降低画质
    if (settings.autoPerformance) autoDetectPerformance();
    /* 读盘自愈（性能模式，BUG-082）：存档里 perfMode=true 时按口径重新降级一次；
       "开启前值"优先取存档里持久化的 perfPrev*（跨刷新可恢复原画质）；
       升级前的老存档没有备份字段 → perfBackup 为空，关闭时回落到出厂 mid/关，
       不会再出现"关掉开关却还是 low"。 */
    if (settings.perfMode) enterPerfMode();
    return settings;
  }

  /** 合并并校验外部数据，保证类型与范围合法 */
  function mergeValidated(data) {
    if (!data || typeof data !== 'object') return;
    if (typeof data.fov === 'number' && isFinite(data.fov)) settings.fov = clamp(data.fov, 60, 110);
    if (typeof data.invertYaw === 'boolean') settings.invertYaw = data.invertYaw;
    if (typeof data.invertPitch === 'boolean') settings.invertPitch = data.invertPitch;
    if (typeof data.sensitivity === 'number' && isFinite(data.sensitivity)) settings.sensitivity = clamp(data.sensitivity, 0.2, 3);
    if (typeof data.moveSpeed === 'number' && isFinite(data.moveSpeed)) settings.moveSpeed = clamp(data.moveSpeed, 0.5, 2);
    if (['low', 'mid', 'high'].indexOf(data.quality) >= 0) settings.quality = data.quality;
    if (typeof data.shadows === 'boolean') settings.shadows = data.shadows;
    // 阴影质量：只接受合法枚举；旧存档没有该字段时保持 standard（观感与改动前一致）
    if (['standard', 'high'].indexOf(data.shadowQuality) >= 0) settings.shadowQuality = data.shadowQuality;
    if (typeof data.fog === 'boolean') settings.fog = data.fog;
    if (typeof data.minimap === 'boolean') settings.minimap = data.minimap;
    if (typeof data.minimapCoins === 'boolean') settings.minimapCoins = data.minimapCoins;
    // 小地图大小：只接受合法枚举，非法值（手改档 / 旧版本写入）保持原值
    if (['auto', 'small', 'medium', 'large'].indexOf(data.minimapSize) >= 0) settings.minimapSize = data.minimapSize;
    if (typeof data.volume === 'number' && isFinite(data.volume)) settings.volume = clamp(data.volume, 0, 1);
    if (typeof data.sfx === 'boolean') settings.sfx = data.sfx;
    if (['tech', 'dungeon', 'forest'].indexOf(data.theme) >= 0) settings.theme = data.theme;
    // 明暗模式：只接受合法枚举；旧存档没有该字段时保持默认 dark（深色），观感与改动前完全一致
    if (['dark', 'light'].indexOf(data.colorMode) >= 0) settings.colorMode = data.colorMode;
    if (typeof data.colorblind === 'boolean') settings.colorblind = data.colorblind;
    // 幽灵对手：仅接受合法枚举值
    if (['ask', 'always', 'never'].indexOf(data.ghostMode) >= 0) settings.ghostMode = data.ghostMode;
    if (typeof data.autoPerformance === 'boolean') settings.autoPerformance = data.autoPerformance;
    /* 性能三件套开关的读盘守卫（历史 BUG-046/051/052/058 都出在"缺守卫"上）：
       只接受真正的布尔值 —— 手改档里写 "true" / 1 / null 一律忽略，保持默认，
       否则会出现"设置里明明是关的，行为却按开算"这类无法复现的怪现象。 */
    if (typeof data.perfMode === 'boolean') settings.perfMode = data.perfMode;
    if (typeof data.viewCull === 'boolean') settings.viewCull = data.viewCull;
    /* BUG-082："开启前值"备份同样走类型守卫：只有合法枚举 / 布尔/null 才接受，
       手改档写进来的一律忽略（保持"无备份"）。 */
    if (['', 'low', 'mid', 'high'].indexOf(data.perfPrevQuality) >= 0) settings.perfPrevQuality = data.perfPrevQuality;
    if (typeof data.perfPrevShadows === 'boolean' || data.perfPrevShadows === null) settings.perfPrevShadows = data.perfPrevShadows;
  }

  /** 低端设备自动降配：内存/核心数偏低时降低画质与像素比 */
  function autoDetectPerformance() {
    var lowEnd = false;
    try {
      var mem = navigator.deviceMemory;         // Chrome/Android 支持
      var cores = navigator.hardwareConcurrency || 4;
      if (typeof mem === 'number' && mem <= 4) lowEnd = true;
      if (cores <= 4) lowEnd = true;
      // 移动端 UA 也倾向保守
      if (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) && cores <= 6) lowEnd = true;
    } catch (e) { /* 忽略 */ }
    if (lowEnd && settings.quality === 'high') {
      settings.quality = 'mid';
      console.info('[settings] 检测到低端设备，已自动将画质调整为"中"');
    }
  }

  /** 保存设置 */
  function saveSettings() {
    safeSet(STORAGE_KEY, JSON.stringify(settings));
  }

  /* ------------------------------------------------------------
   * 性能模式（激进）的级联：记住旧值 → 降级 → 关闭时恢复
   * ------------------------------------------------------------
   * 用户口径（2026-11-15）：
   *   ① 打开时把 quality 写成 low、shadows 写成 false —— **写进设置**，
   *      让玩家在设置面板里看得见当前值（不是偷偷降级）；
   *   ② 记住打开前的值，关闭时恢复；
   *   ③ 不静默改存档里的其它字段。
   *
   * 为什么"备份"现在改为**落盘**（BUG-082，2026-11-28.2）：
   *   旧实现只把 perfBackup 放在内存，`开了性能模式 → 刷新页面 → 再关掉` 时原值已丢，
   *   只能恢复降级后的 low —— 与设置面板「关闭后恢复原设置」的承诺不符。
   *   现在把"开启前值"写进 perfPrevQuality / perfPrevShadows 两个字段随设置一起落盘。
   *   风险控制（本项目的存档结构变更历史上出过一串 BUG）：① 旧存档没有这两个字段
   *   → 保持默认空值，等价于"无备份"，**无需迁移**；② 读盘侧走类型守卫（只认合法枚举
   *   /布尔/null），手改档写坏只会退化成"无备份"；③ 正常关闭/手动改画质/重置都会清空它们，
   *   不会把上一次的备份残留到下一次开启。
   * ── 为什么级联不调用 S.set('quality', ...) ──
   *   setSetting 末尾会无条件 emit；在 set('perfMode') 的处理里再 set('quality')
   *   就会重入 onSettingChanged。虽然只要不在 quality 分支里回写 perfMode 就不会
   *   无限递归，但那种"靠调用方自觉"的写法太脆：这里直接写生效值，
   *   只广播**一次** perfMode 事件，由 main.js 把 quality/shadows 的效果一并应用。
   * ---------------------------------------------------------- */
  /** 性能模式打开前的 {quality, shadows}；null = 当前没开性能模式 / 备份已消费 */
  var perfBackup = null;

  /** "开启前值"备份是否可用（读盘侧类型守卫，与 mergeValidated 同一口径） */
  function validPerfPrev(q, sh) {
    return (['low', 'mid', 'high'].indexOf(q) >= 0) && typeof sh === 'boolean';
  }

  /**
   * 进入性能模式：记录旧值并降级（只动 quality / shadows 两个字段）。
   * BUG-082：优先取存档里持久化的 perfPrev*（跨刷新可恢复）；没有持久备份时，
   * 只有"此刻确实是非降级值"才把此刻的值记为备份并落盘 ——
   * 读盘自愈路径下此刻可能已经是 low（升级前的老存档），那种情况保持 perfBackup=null，
   * 让 exitPerfMode 回落到出厂 mid/关，绝不把 low 当成"开启前值"。
   */
  function enterPerfMode() {
    if (!perfBackup) {
      if (validPerfPrev(settings.perfPrevQuality, settings.perfPrevShadows)) {
        perfBackup = { quality: settings.perfPrevQuality, shadows: settings.perfPrevShadows };
      } else if (settings.quality !== 'low' || settings.shadows !== false) {
        perfBackup = { quality: settings.quality, shadows: settings.shadows };
        settings.perfPrevQuality = perfBackup.quality;
        settings.perfPrevShadows = perfBackup.shadows;
      } else {
        perfBackup = null;   // 老存档：已在降级态、无备份 → 关闭时回落出厂值
      }
    }
    settings.quality = 'low';
    settings.shadows = false;
  }

  /** 退出性能模式：恢复旧值（没有备份时回落到默认值，绝不把 low/关 当成"恢复"） */
  function exitPerfMode() {
    if (perfBackup) {
      settings.quality = perfBackup.quality;
      settings.shadows = perfBackup.shadows;
    } else {
      settings.quality = DEFAULT_SETTINGS.quality;
      settings.shadows = DEFAULT_SETTINGS.shadows;
    }
    perfBackup = null;
    // 备份已消费：清掉落盘副本，避免残留到下一次开启
    settings.perfPrevQuality = '';
    settings.perfPrevShadows = null;
  }

  /** 当前是否有性能模式的备份（测试 / 排错用；只读） */
  function peekPerfBackup() {
    return perfBackup ? { quality: perfBackup.quality, shadows: perfBackup.shadows } : null;
  }

  /** 修改单个设置项并广播（realTime 表示是否需要立即作用于引擎） */
  function setSetting(key, value) {
    if (!(key in DEFAULT_SETTINGS)) return;
    // 走与加载时同一套校验：原来只判 key 存在，运行时写入非法值（字符串 fov、
    // 越界音量）照样落盘，下次启动才被静默丢弃。这里用探测对象过一遍，
    // 非法值会因校验不通过而保持原值。
    var probe = assign({}, settings);
    probe[key] = value;
    mergeValidated(probe);
    // 用户手动改过画质 → 关掉自动性能适配，避免下次加载被静默降回 mid
    if (key === 'quality') settings.autoPerformance = false;
    /* 画质 / 阴影被玩家手动改成"与性能模式相反的值" → 性能模式自动退出
       （否则会出现"开关开着、画质却是高"的自相矛盾状态）。
       直接改字段、不重入 set：本函数末尾只广播一次原事件。
       注意**不恢复**备份：玩家刚刚手动改的那一项就是他要的，不能被我们改回去。 */
    if ((key === 'quality' || key === 'shadows') && settings.perfMode &&
        (settings.quality !== 'low' || settings.shadows !== false)) {
      settings.perfMode = false;
      perfBackup = null;
      // BUG-082：落盘备份也要清，否则下次开性能模式会"恢复"到更早一次的旧值
      settings.perfPrevQuality = '';
      settings.perfPrevShadows = null;
    }
    // 性能模式的一键降级 / 恢复（见上方注释）
    if (key === 'perfMode') {
      if (settings.perfMode) enterPerfMode();
      else exitPerfMode();
    }
    saveSettings();
    // 广播生效值而不是入参：非法入参被校验丢弃时，监听者拿到的必须是真正生效的值
    emit({ key: key, value: settings[key], settings: settings });
  }

  /** 批量应用（用于 UI 初始化同步，不触发广播） */
  function replaceAll(data) {
    mergeValidated(data);
    saveSettings();
  }

  /** 重置为默认设置 */
  function resetSettings() {
    settings = assign({}, DEFAULT_SETTINGS);
    // 重置会关掉性能模式：备份必须一起清，否则下次打开性能模式会"恢复"到重置前的旧值
    perfBackup = null;
    saveSettings();
    emit({ key: '*', value: null, settings: settings, reset: true });
    return settings;
  }

  /** 订阅设置变更 */
  function onSettingChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  /** 广播变更 */
  function emit(evt) {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](evt); } catch (e) { console.warn('[settings] listener error', e); }
    }
  }

  /* ============================================================
   * MG.Storage：localStorage 的"会报错、会自救"包装（BUG-078，2026-11-28）
   * ------------------------------------------------------------
   * 背景（Win7 存档丢失事故的调查结论）：
   *   ① 全代码库没有配额预检/占用统计；
   *   ② 写失败一律静默（旧 safeSet 只 return false，无任何提示）——
   *      玩家界面上金币照涨，磁盘上什么都没写，下次启动就"回到最开始"；
   *   ③ 坏档被"默认值回写"永久覆盖，而且没有备份；
   *   ④ 玩家侧没有导出通道（导出/导入藏在开发者面板验证门后）。
   * 这个模块负责 ①② 与"坏档备份"的公共能力（③④ 由各模块与 UI 使用它实现）：
   *   · 写失败 → 先按级腾空间（回放模块注册 reclaimer）→ 重试两次 → 仍失败则**上报**；
   *   · 上报走 onError 订阅，UI 负责 toast，开发者面板「日志」也能看到；
   *   · 提供字节统计 health()（按 UTF-16 ×2 计，与 Chrome 口径一致）；
   *   · backupCorrupt() 把坏档原文另存到 `<key>.corrupt`，不覆盖原 key。
   * 注意：这是**兜底**而不是"配额管理"——本机其他本地网页占满的池子我们腾不出来，
   * 只能如实告诉玩家（这正是本次事故的关键：以前什么都不说）。
   * ============================================================ */
  var storeErrorListeners = [];
  var storeReclaimers = [];
  var storeLastNotifyAt = 0;
  var storeFailureCount = 0;
  var storeAvail = null;

  /** localStorage 是否可写（懒探测，结果缓存；隐私模式/被禁用返回 false） */
  function storeAvailable() {
    if (storeAvail !== null) return storeAvail;
    try {
      var probe = '__maze3d_probe__';
      global.localStorage.setItem(probe, '1');
      global.localStorage.removeItem(probe);
      storeAvail = true;
    } catch (e) {
      storeAvail = false;
    }
    return storeAvail;
  }

  function storeGet(key) {
    if (!storeAvailable()) return null;
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }

  /** 一次原始写（不腾空间、不通知）；成功 true，失败 false 并把异常留在 storeLastError */
  var storeLastError = null;
  function storeTryWrite(key, str) {
    try {
      global.localStorage.setItem(key, str);
      return true;
    } catch (e) {
      storeLastError = e;
      // 写失败后探测结果作废：下次写之前重新判断（可能是刚被占满）
      storeAvail = null;
      return false;
    }
  }

  /** 让注册方腾空间（回放模块会注册：按 savedAt 删最旧的回放） */
  function storeReclaim(aggressive) {
    for (var i = 0; i < storeReclaimers.length; i++) {
      try { storeReclaimers[i](!!aggressive); } catch (e) { /* 单个租户失败不影响其它 */ }
    }
  }

  /** 上报告警（节流 6s 一次，避免写失败时每帧刷 toast） */
  function storeNotify(reason, key) {
    storeFailureCount++;
    var now = Date.now();
    if (now - storeLastNotifyAt < 6000) return;
    storeLastNotifyAt = now;
    var info = { reason: reason, key: key, at: now, count: storeFailureCount };
    for (var i = 0; i < storeErrorListeners.length; i++) {
      try { storeErrorListeners[i](info); } catch (e) { /* 忽略订阅方异常 */ }
    }
    try {
      console.warn('[storage] 写入失败：', reason, key, storeLastError && storeLastError.name);
    } catch (e2) { /* 老内核 console 异常可忽略 */ }
  }

  /**
   * 写入一个 key（带自救）：
   *   1) 直接写；成功即返回；
   *   2) 失败 → 让租户腾空间（温和：回放裁到 MAX_REPLAYS/2 = 3）→ 重试；
   *   3) 仍失败 → 激进腾空间（回放裁到 2）→ 重试；
   *   4) 仍失败 → 上报（UI toast），返回 false。
   * @returns {boolean} 是否最终写成功
   */
  function storeSet(key, value) {
    if (value === null || value === undefined) return storeRemove(key);
    var str = String(value);
    if (!storeAvailable()) { storeNotify('unavailable', key); return false; }
    if (storeTryWrite(key, str)) return true;
    storeReclaim(false);
    if (storeTryWrite(key, str)) return true;
    storeReclaim(true);
    if (storeTryWrite(key, str)) return true;
    storeNotify('quota', key);
    return false;
  }

  function storeRemove(key) {
    if (!storeAvailable()) return false;
    try { global.localStorage.removeItem(key); return true; } catch (e) { return false; }
  }

  /**
   * 把坏档原文另存一份（不覆盖原 key，供玩家/开发者事后导出）。
   * 只在解析失败的路径上调；备份本身也可能因为配额失败 —— 那就不备份，
   * 但绝不因此把默认值写回去（那才是"永久丢档"的直接原因）。
   * @returns {string|null} 成功时返回备份 key 名
   */
  function storeBackupCorrupt(key, raw) {
    if (raw === null || raw === undefined) return null;
    var bkey = key + '.corrupt';
    try {
      // 单条上限 200k 字符：坏档通常很小，过大只备份前 200k 以免又撑爆配额
      global.localStorage.setItem(bkey, String(raw).slice(0, 200000));
      return bkey;
    } catch (e) {
      return null;
    }
  }

  /** 字节统计（UTF-16 按 ×2；Chrome 单 origin 配额按 5MB 计） */
  function storeHealth() {
    var used = 0, keys = 0;
    if (storeAvailable()) {
      try {
        for (var i = 0; i < global.localStorage.length; i++) {
          var k = global.localStorage.key(i);
          if (!k) continue;
          var v = global.localStorage.getItem(k) || '';
          used += (k.length + v.length) * 2;
          keys++;
        }
      } catch (e) { /* 统计失败不影响主流程 */ }
    }
    var quota = 5 * 1024 * 1024;
    return {
      available: storeAvailable(),
      used: used,
      quota: quota,
      ratio: quota > 0 ? used / quota : 0,
      keys: keys,
      failures: storeFailureCount
    };
  }

  /** 导出全部本游戏存档（玩家侧备份通道） */
  function storeExportAll() {
    var out = { app: 'maze3d', v: 1, exportedAt: new Date().toISOString(), keys: {} };
    if (storeAvailable()) {
      try {
        for (var i = 0; i < global.localStorage.length; i++) {
          var k = global.localStorage.key(i);
          if (!k || k.indexOf('maze3d.') !== 0 || k.indexOf('.corrupt') >= 0) continue;
          out.keys[k] = global.localStorage.getItem(k);
        }
      } catch (e) { out.error = String((e && e.message) || e); }
    }
    return JSON.stringify(out);
  }

  /**
   * 导入存档：只接受 `maze3d.*` 前缀、值为字符串；逐条写，返回成功/失败清单。
   * @returns {{ok:boolean, written:number, failed:Array<string>, reason?:string}}
   */
  function storeImportAll(text) {
    var data;
    try { data = JSON.parse(String(text)); }
    catch (e) { return { ok: false, written: 0, failed: [], reason: 'bad-json' }; }
    if (!data || typeof data !== 'object' || !data.keys || typeof data.keys !== 'object') {
      return { ok: false, written: 0, failed: [], reason: 'bad-format' };
    }
    var written = 0, failed = [], skipped = 0;
    for (var k in data.keys) {
      if (!Object.prototype.hasOwnProperty.call(data.keys, k)) continue;
      // 安全边界：只接受本游戏前缀，避免导入任意 key（与 dev.js 的既有口径一致）
      if (k.indexOf('maze3d.') !== 0 || k.indexOf('..') >= 0) { skipped++; continue; }
      if (typeof data.keys[k] !== 'string') { skipped++; continue; }
      if (storeSet(k, data.keys[k])) written++;
      else failed.push(k);
    }
    return { ok: failed.length === 0, written: written, failed: failed, skipped: skipped };
  }

  /** 订阅存储告警（UI 用来弹 toast）；返回取消订阅函数 */
  function storeOnError(fn) {
    if (typeof fn !== 'function') return function () {};
    storeErrorListeners.push(fn);
    return function () {
      var idx = storeErrorListeners.indexOf(fn);
      if (idx >= 0) storeErrorListeners.splice(idx, 1);
    };
  }

  /** 注册"腾空间"回调（回放模块会调，参数 aggressive:boolean） */
  function storeRegisterReclaimer(fn) {
    if (typeof fn === 'function') storeReclaimers.push(fn);
  }

  /* ------------------------------------------------------------
   * 最佳记录： { simple: {time, steps}, medium: {...}, hard: {...} }
   * ---------------------------------------------------------- */
  function loadRecords() {
    var raw = safeGet(RECORD_KEY);
    if (!raw) return {};
    try {
      var v = JSON.parse(raw);
      // 结构损坏（顶层是数字/字符串、或某个难度项不是对象）时按空记录处理，
      // 否则 submitRecord 里 cur.time 恒 undefined、成绩从此刻起永不更新
      if (!v || typeof v !== 'object') return {};
      // 数组也算"不是记录表"：rec[diff] = {...} 写进数组后 JSON.stringify 会丢掉非下标键，
      // 等于成绩静默不落盘
      if (Object.prototype.toString.call(v) === '[object Array]') return {};
      /* 难度体系重构（2026-11-15）：旧结构里的成绩对应的迷宫尺寸已经变了，
         按用户口径整份作废并删除，避免错配。 */
      if (v.schema !== RECORD_SCHEMA) {
        try { global.localStorage.removeItem(RECORD_KEY); } catch (e2) { /* 隐私模式等：忽略 */ }
        return {};
      }
      /* BUG-090（2026-11-28.2）：嵌套的 records 也必须**不是数组** —— 数组的 typeof
         同样是 'object'，原样返回后 rec[diff]=... 只是给数组挂非下标属性，
         JSON.stringify 会把它丢掉（写回仍是 records:[]），成绩从此刻起"每次都是新纪录、
         刷新即消失"。顶层数组已有同族守卫（见上），这里补齐嵌套层。 */
      var r = v.records;
      if (!r || typeof r !== 'object') return {};
      if (Object.prototype.toString.call(r) === '[object Array]') return {};
      return r;
    } catch (e) { return {}; }
  }
  function saveRecords(rec) {
    safeSet(RECORD_KEY, JSON.stringify({ schema: RECORD_SCHEMA, records: rec || {} }));
  }

  /**
   * 提交一条成绩，仅当更优时更新
   * @returns {{isBest:boolean, best:object}}
   */
  function submitRecord(diff, time, steps) {
    var rec = loadRecords();
    var cur = rec[diff];
    // 存档里 time <= 0 / 步数非法的旧条目按无效处理：0 秒记录会让"更优"判定恒为 false
    // （0 < 任何正数），成绩从此刻起永不更新 —— 与 loadRecords 注释承诺的自愈一致
    if (cur && (typeof cur !== 'object' || !isFinite(cur.time) || cur.time <= 0 || !isFinite(cur.steps))) cur = null;
    // 入参必须是有限正用时：原实现把非法值兜底成 0，等于把"坏输入"写成了"理论最佳"，
    // 而 MG.Ranking.add 的守卫是明确拒绝 0 秒直占榜首的，这里按同一口径拒绝而不是兜底。
    if (!isFinite(Number(time)) || Number(time) <= 0) {
      return { isBest: false, best: cur || null, all: rec };
    }
    var s = Number(steps);
    if (!isFinite(s) || s < 0) s = 0;
    steps = s;
    var isBest = false;
    // 时间按 1ms 容差比较：存储的是未舍入的 elapsed，浮点严格相等几乎不可能命中，
    // 会导致"同样快但步数更少"无法更新记录
    var EPS = 1e-3;
    var better = !cur ||
      (time < cur.time - EPS) ||
      (Math.abs(time - cur.time) <= EPS && steps < cur.steps);
    if (better) {
      rec[diff] = { time: time, steps: steps, date: new Date().toISOString().slice(0, 10) };
      saveRecords(rec);
      isBest = true;
    }
    return { isBest: isBest, best: rec[diff] || null, all: rec };
  }

  /* ------------------------------------------------------------
   * 成就
   * ---------------------------------------------------------- */
  var ACHIEVEMENTS = [
    { id: 'first_win',   name: '初次通关',       desc: '首次到达迷宫终点' },
    { id: 'no_autopath', name: '自力更生',       desc: '不使用自动寻路通关' },
    /* 2026-11-15 难度重构：'hard_win' 现在指 121×121 巨型迷宫；'fast_simple' 的简单档从 11×11 升成 21×21，
       阈值 40s → 90s（见 main.js 的判定）。成就 **id 不变**，所以老玩家已解锁的不会被回收。 */
    { id: 'hard_win',    name: '勇者无畏',       desc: '困难难度（121×121 巨型迷宫）通关' },
    { id: 'fast_simple', name: '疾风步',         desc: '简单难度 90 秒内通关' },
    { id: 'explorer',    name: '探险家',         desc: '累计通关 5 次' },
    { id: 'collector',   name: '收藏家',         desc: '单局收集所有金币' }
  ];

  function loadAchievements() {
    var raw = safeGet(ACHIEVE_KEY);
    if (!raw) return {};
    try {
      var a = JSON.parse(raw);
      /* 必须真的是"普通对象"：JSON.parse('5') / '"x"' 会得到原始值，而 a || {} 只挡得住
         null/false/0 —— 留下数字或字符串的话，后面 unlockAchievement 里的
         a[id] = ... 在严格模式下会抛 TypeError，异常正好落在 onVictory 的
         "金币入账之后、showWin() 之前"，表现为通关后胜利界面出不来、本局卡死。 */
      if (!a || typeof a !== 'object' || Object.prototype.toString.call(a) === '[object Array]') return {};
      return a;
    } catch (e) { return {}; }
  }
  function saveAchievements(a) { safeSet(ACHIEVE_KEY, JSON.stringify(a)); }

  /** 解锁成就，返回是否为新解锁 */
  function unlockAchievement(id) {
    var a = loadAchievements();
    if (a[id]) return false;
    a[id] = { date: new Date().toISOString().slice(0, 10) };
    saveAchievements(a);
    return true;
  }

  /** 增加计数器类成就数据（如通关次数） */
  function bumpCounter(id) {
    var a = loadAchievements();
    var key = 'counter_' + id;
    // 旧档 / 手改档里可能是字符串（"5"），直接 +1 会变成字符串拼接（"51"、"511"…）；
    // 这里数值化后再累加：既修掉拼接，又保留玩家已有的通关计数（不静默清零）
    var prev = Number(a[key]);
    if (!isFinite(prev) || prev < 0) prev = 0;
    a[key] = prev + 1;
    saveAchievements(a);
    return a[key];
  }
  function getCounter(id) {
    var a = loadAchievements();
    var v = Number(a['counter_' + id]);
    return (isFinite(v) && v >= 0) ? v : 0;
  }

  /* ------------------------------------------------------------
   * 导出
   * ---------------------------------------------------------- */
  MG.Storage = {
    available: storeAvailable,
    get: storeGet,
    set: storeSet,
    remove: storeRemove,
    backupCorrupt: storeBackupCorrupt,
    health: storeHealth,
    exportAll: storeExportAll,
    importAll: storeImportAll,
    onError: storeOnError,
    registerReclaimer: storeRegisterReclaimer
  };

  MG.Settings = {
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    ACHIEVEMENTS: ACHIEVEMENTS,
    get: function () { return settings; },
    load: loadSettings,
    save: saveSettings,
    set: setSetting,
    replaceAll: replaceAll,
    reset: resetSettings,
    onSettingChange: onSettingChange,
    clamp: clamp,
    // 性能模式（2026-11-15）：备份快照只读出口，供无头自证脚本断言"关闭后完全恢复"
    peekPerfBackup: peekPerfBackup,
    // 记录 / 成就
    loadRecords: loadRecords,
    submitRecord: submitRecord,
    loadAchievements: loadAchievements,
    unlockAchievement: unlockAchievement,
    bumpCounter: bumpCounter,
    getCounter: getCounter
  };

  // data 只作为只读兼容入口：始终指向"当前"设置对象，
  // 不再是可能过期的旧快照（resetSettings 后引用会被替换）
  Object.defineProperty(MG.Settings, 'data', {
    get: function () { return settings; },
    enumerable: false,
    configurable: true
  });

})(window);
