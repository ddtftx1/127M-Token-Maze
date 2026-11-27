/* ============================================================
 * js/replay.js
 * 回放 / 幽灵模块
 * - 记录玩家路径帧（默认每 100ms 一帧）
 * - 压缩存储：位置保留 2 位小数、朝向 3 位小数、时间戳用相对时间（2 位小数）
 * - localStorage 按「难度 + 种子」为 key 存储
 * - 帧插值采样：供通关后回放与"幽灵实时对战"共用
 * - 幽灵模型：半透明胶囊体（简单几何体）
 * ============================================================ */
(function (global) {
  'use strict';

  var MG = global.MG = global.MG || {};
  var THREE = global.THREE;

  /** localStorage key 前缀 */
  var PREFIX = 'maze3d.replay.v1.';
  /**
   * 当前关卡布局版本（BUG-067，2026-11-14）。
   * 取 MG.Maze.LAYOUT_VERSION —— 终点位置规则一变，同 seed 的关卡布局就变了，
   * 旧回放/幽灵如果还按老路径重放，会出现"幽灵跑向一个已经不存在的终点"。
   * 所以存盘时记下当时的布局版本，读取时版本不符即视为无效并顺手删除（用户口径：
   * 旧回放自动失效）。maze.js 在本模块之前加载，正常一定取得到；取不到时退回 1。
   */
  function layoutVersion() {
    return (MG.Maze && MG.Maze.LAYOUT_VERSION) ? MG.Maze.LAYOUT_VERSION : 1;
  }
  /**
   * 全局最多保留的回放条数（防止 localStorage 膨胀）。
   * ── 2026-11-28（BUG-078）由 8 降到 6 ──
   * Win7 存档丢失事故的调查结论指出：回放实测 8 局 ≈ 3.56 MB，占 Chrome 单 origin
   * 5 MB 配额的 71%；而 `file://` 协议下本机所有本地网页**共用同一个存储池**，
   * 配额一旦被挤满，settings / records / achievements / wallet / checkin 这些
   * 核心 key 的写入会失败（旧版还是静默失败 → 玩家看到"存档回到最开始"）。
   * 6 局 × 约 450 KB ≈ 2.7 MB，给核心存档留出约 2 MB 余量；
   * 配额真被别的东西占满时，MG.Storage 还会触发 `prune(2)` 级联腾空间。
   */
  var MAX_REPLAYS = 6;
  /** 采样间隔（秒） */
  var SAMPLE_INTERVAL = 0.1;
  /**
   * 单局最大帧数保护（9000 帧 × 0.1s ≈ 15 分钟）
   * 原 12000 帧（20 分钟）配合 24 局会撑爆 localStorage 5MB 配额，故同时下调条数与单局帧数
   */
  var MAX_FRAMES = 9000;
  /**
   * 巨型迷宫（网格边长 > 60，即 121×121 那一档）的采样间隔（秒）。
   * 起因（2026-11-15 难度体系重构的连带问题）：MAX_FRAMES=9000 在默认 100ms 采样下只覆盖
   * **15 分钟**，而新困难档一局 10~20 分钟 —— 100ms 采样会让回放/幽灵在途中被**静默截断**，
   * 幽灵永远走不到终点（而幽灵对战的卖点就是"沿历史路径走到终点"）。
   * 200ms 下 9000 帧可覆盖 30 分钟，代价是幽灵动作略粗（5Hz），对"看个大概路线"完全够用。
   */
  var LARGE_MAZE_INTERVAL = 0.2;
  /** 网格边长超过这个值就算"巨型迷宫"（121×121 = 121；31×31 = 31 仍走默认 100ms） */
  var LARGE_MAZE_SIZE = 60;

  /** 按网格边长选采样间隔（秒）：普通迷宫 0.1，巨型迷宫 0.2（见上方注释） */
  function pickSampleInterval(mazeSize) {
    return (typeof mazeSize === 'number' && mazeSize > LARGE_MAZE_SIZE) ? LARGE_MAZE_INTERVAL : SAMPLE_INTERVAL;
  }

  /* BUG-078：走 MG.Storage —— 它会在配额失败时回调本模块注册的 reclaimer 腾空间、
     再重试、最后把失败上报给 UI（不再静默）。 */
  function safeGet(key) {
    if (MG.Storage) return MG.Storage.get(key);
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }
  function safeSet(key, value) {
    if (MG.Storage) return MG.Storage.set(key, value);
    try { global.localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }

  /** 生成存储 key（种子可能含特殊字符，做 URI 编码） */
  function makeKey(diffKey, seed) {
    return PREFIX + String(diffKey) + '.' + encodeURIComponent(String(seed == null ? '' : seed));
  }

  /** 单帧压缩：[x, z, yaw, t] */
  function compressFrame(x, z, yaw, t) {
    return [
      Math.round(x * 100) / 100,
      Math.round(z * 100) / 100,
      Math.round(yaw * 1000) / 1000,
      Math.round(t * 100) / 100
    ];
  }

  /* ------------------------------------------------------------
   * 记录器
   * ---------------------------------------------------------- */
  function createRecorder(opts) {
    /* 采样间隔可注入（2026-11-15）：巨型迷宫要放粗到 200ms 才不会撞上 MAX_FRAMES 被截断，
       见 pickSampleInterval 的注释。默认仍是 100ms，老调用方行为不变。 */
    var interval = (opts && typeof opts.sampleInterval === 'number' && opts.sampleInterval > 0)
      ? opts.sampleInterval : SAMPLE_INTERVAL;
    return {
      frames: [],
      acc: 0,
      time: 0,
      done: false,
      sampleInterval: interval,

      /**
       * 每帧推进
       * @param {number} dt 帧间隔（秒）
       * @param {number} x 玩家世界 x
       * @param {number} z 玩家世界 z
       * @param {number} yaw 玩家朝向（弧度）
       */
      update: function (dt, x, z, yaw) {
        if (this.done) return;
        this.time += dt;
        this.acc += dt;
        // 第一帧立即记录（起点）
        if (this.frames.length === 0) {
          this.frames.push(compressFrame(x, z, yaw, 0));
          this.acc = 0;
          return;
        }
        while (this.acc >= this.sampleInterval && this.frames.length < MAX_FRAMES) {
          this.acc -= this.sampleInterval;
          this.frames.push(compressFrame(x, z, yaw, this.time));
        }
        if (this.frames.length >= MAX_FRAMES) this.acc = 0;
      },

      /** 结束并返回帧序列（可补录终点帧） */
      finish: function (x, z, yaw) {
        this.done = true;
        if (typeof x === 'number' && typeof z === 'number') {
          // 终点帧时间戳必须严格大于上一帧：
          // 1) dt 极小时 this.time 可能与上一帧相同 → sample 二分定位会"粘住"上一帧姿态；
          // 2) compressFrame 会把 t 舍入到 0.01s，故这里按 0.01 的步长保证严格递增
          var tEnd = this.time;
          if (this.frames.length) {
            var prevT = this.frames[this.frames.length - 1][3];
            if (tEnd <= prevT) tEnd = prevT + 0.01;
          }
          // 终点帧同样受帧数上限约束：否则可能存出 MAX_FRAMES + 1 帧，
          // 与"单局最多 9000 帧"的注释口径不一致
          if (this.frames.length < MAX_FRAMES) this.frames.push(compressFrame(x, z, yaw || 0, tEnd));
        }
        return this.frames;
      }
    };
  }

  /* ------------------------------------------------------------
   * 存储
   * ---------------------------------------------------------- */

  /**
   * 保存一局回放
   * - 写入前会修剪超出上限的旧回放；若仍因存储配额失败，会再修剪一次并重试
   * - 可能因 localStorage 配额不足返回 false（此时已尽力腾空间并重试）
   * @param {string} diffKey 难度
   * @param {string} seed 种子
   * @param {Array} frames 帧序列
   * @param {Object} [meta] {time, steps, auto}
   * @returns {boolean} 是否保存成功（false = 配额不足等）
   */
  function save(diffKey, seed, frames, meta) {
    if (!frames || frames.length < 2) return false;
    meta = meta || {};
    var payload = {
      v: 1,
      /* BUG-067：记录生成这一局时用的关卡布局版本。读取时会比对，
         不符的旧记录直接作废并删除（同 seed 的关卡布局已经变了）。 */
      layout: layoutVersion(),
      diff: String(diffKey),
      seed: String(seed == null ? '' : seed),
      date: new Date().toISOString().slice(0, 10),
      savedAt: Date.now(),
      time: meta.time || frames[frames.length - 1][3] || 0,
      steps: meta.steps || 0,
      auto: !!meta.auto,
      frames: frames
    };
    var key = makeKey(diffKey, seed);
    var json = JSON.stringify(payload);
    // 写入前先修剪一次，尽量腾出配额空间
    prune();
    var ok = safeSet(key, json);
    if (!ok) {
      // 仍然失败（配额紧张）：再清一批最旧的，然后重试一次
      prune();
      ok = safeSet(key, json);
    }
    if (!ok) {
      // 二次修剪后仍失败：激进修剪——保留条数减半（8 → 4），仍失败则继续减半（4 → 2 → 1）。
      // 隐私模式 / 旧 Safari / 部分安卓 WebView 的配额可能只有 2MB，
      // 8 局长回放放不下时必须让出空间，否则回放功能彻底不可用。
      // 注意：prune(n) 在"现存条数 ≤ n"时不会删除任何东西，
      // 所以必须逐级减半才能真正腾出空间（单次 prune(4) 在恰好 4 条时是空操作）。
      var keep = Math.floor(MAX_REPLAYS / 2);
      while (!ok && keep >= 1) {
        prune(keep);
        ok = safeSet(key, json);
        keep = Math.floor(keep / 2);
      }
    }
    if (ok) {
      // 每次保存成功后都收敛一次，保证回放键数量始终 ≤ MAX_REPLAYS
      prune();
    } else if (MG.UI && MG.UI.toast) {
      // 加载顺序保护：UI 未就绪时静默（不影响游戏主流程）
      MG.UI.toast('回放保存失败，请清理浏览器缓存', 3000);
    }
    return ok;
  }

  /**
   * 校验帧序列形状：必须是 >= 2 帧的数组，每帧是 4 个有限数字 [x, z, yaw, t]。
   * 损坏/被手改的存档若不校验，sample() 会在主循环里每帧抛 TypeError
   * （幽灵与回放都走它），整局逻辑被跳过且不自愈。
   */
  function validFrames(frames) {
    if (Object.prototype.toString.call(frames) !== '[object Array]') return false;
    if (frames.length < 2) return false;
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i];
      if (!f || f.length < 4) return false;
      for (var j = 0; j < 4; j++) {
        if (typeof f[j] !== 'number' || !isFinite(f[j])) return false;
      }
    }
    return true;
  }

  /**
   * 读取一局回放的原始 JSON 并做两层校验：
   * ① 关卡布局版本必须与当前一致（BUG-067）——不符说明这个 seed 的关卡已经变了，
   *    记录直接作废，并**顺手删除**（用户口径：旧回放自动失效），免得白占配额；
   * ② 帧序列形状必须合法（见 validFrames 的说明）。
   * @returns {Object|null} 解析后的 payload，无效时 null
   */
  function readValid(diffKey, seed) {
    var raw = safeGet(makeKey(diffKey, seed));
    if (!raw) return null;
    try {
      var data = JSON.parse(raw);
      if (!data || !validFrames(data.frames)) return null;
      if (data.layout !== layoutVersion()) {
        // 旧布局的回放：删除并当作不存在（幽灵/回放都会得到 null 走各自的无数据分支）
        try { global.localStorage.removeItem(makeKey(diffKey, seed)); } catch (e) { /* 忽略 */ }
        return null;
      }
      return data;
    } catch (e) {
      return null;
    }
  }

  /** 读取一局回放的帧序列（不存在、布局版本不符或已损坏返回 null） */
  function load(diffKey, seed) {
    var data = readValid(diffKey, seed);
    return data ? data.frames : null;
  }

  /** 读取完整回放数据（含 meta） */
  function loadFull(diffKey, seed) {
    return readValid(diffKey, seed);
  }

  /**
   * 清理最旧的回放，保持总条数不超过上限
   * @param {number} [keep] 本次保留条数（默认 MAX_REPLAYS）；
   *   配额紧张时传更小的值做"激进修剪"，按 savedAt 排序删除最旧的
   */
  function prune(keep) {
    var limit = (typeof keep === 'number' && keep > 0) ? keep : MAX_REPLAYS;
    try {
      var keys = [];
      var i;
      for (i = 0; i < global.localStorage.length; i++) {
        var k = global.localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) keys.push(k);
      }
      /* 先扫一遍：布局版本不符的旧记录（BUG-067）**无条件清掉**，再看条数上限。
         顺序很重要 —— 早期版本把 `keys.length <= limit` 的早退放在前面，
         于是"只有一条旧布局记录、总数也没超上限"时它会一直留在库里（虽然被读到就会删，
         但没被读到的就一直白占配额）。独立验证者指出后改成先清后判。 */
      var items = [];
      for (i = 0; i < keys.length; i++) {
        var savedAt = 0;
        var stale = false;
        try {
          var d = JSON.parse(global.localStorage.getItem(keys[i]) || '{}');
          savedAt = d.savedAt || 0;
          if (d.layout !== layoutVersion()) stale = true;
        } catch (e) { /* 损坏数据视为最旧 */ }
        if (stale) {
          try { global.localStorage.removeItem(keys[i]); } catch (e2) { /* 忽略 */ }
          continue;
        }
        items.push({ key: keys[i], savedAt: savedAt });
      }
      if (items.length <= limit) return;
      items.sort(function (a, b) { return a.savedAt - b.savedAt; });
      var removeCount = items.length - limit;
      for (i = 0; i < removeCount; i++) {
        try { global.localStorage.removeItem(items[i].key); } catch (e3) { /* 忽略 */ }
      }
    } catch (e) { /* 忽略 */ }
  }

  /* ------------------------------------------------------------
   * 采样（回放 / 幽灵共用）
   * ---------------------------------------------------------- */

  /** 最短角插值 */
  function lerpAngle(a, b, t) {
    var diff = b - a;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    return a + diff * t;
  }

  /**
   * 按时间 t 在帧序列中采样（线性插值）
   * @returns {{x:number, z:number, yaw:number}|null}
   */
  function sample(frames, t) {
    // 调用方（回放 / 幽灵）已经过滤过，这里再兜一层：损坏帧直接返回 null，
    // 让"这一帧没有幽灵"而不是"整个主循环抛异常"
    if (!validFrames(frames)) return null;
    if (typeof t !== 'number' || !isFinite(t)) return null;
    if (t <= frames[0][3]) {
      return { x: frames[0][0], z: frames[0][1], yaw: frames[0][2] };
    }
    var last = frames[frames.length - 1];
    if (t >= last[3]) {
      return { x: last[0], z: last[1], yaw: last[2] };
    }
    // 二分查找区间
    var lo = 0, hi = frames.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (frames[mid][3] <= t) lo = mid; else hi = mid;
    }
    var a = frames[lo], b = frames[hi];
    var span = (b[3] - a[3]) || SAMPLE_INTERVAL;
    var u = Math.max(0, Math.min(1, (t - a[3]) / span));
    return {
      x: a[0] + (b[0] - a[0]) * u,
      z: a[1] + (b[1] - a[1]) * u,
      yaw: lerpAngle(a[2], b[2], u)
    };
  }

  /* ------------------------------------------------------------
   * 幽灵模型（半透明胶囊体 + 光环 + 朝向标记）
   * ---------------------------------------------------------- */
  function createGhost(scene) {
    var group = new THREE.Group();
    group.name = 'replayGhost';

    var ghostMat = new THREE.MeshLambertMaterial({
      color: 0x7dffb0, transparent: true, opacity: 0.42,
      emissive: 0x123c26, depthWrite: false
    });

    var bodyGeo = THREE.CapsuleGeometry
      ? new THREE.CapsuleGeometry(0.34, 0.95, 6, 14)
      : new THREE.CylinderGeometry(0.34, 0.34, 1.35, 14);
    var body = new THREE.Mesh(bodyGeo, ghostMat);
    body.position.y = 1.05;
    group.add(body);

    // 朝向标记（小圆锥，指向 -Z，与玩家 forward 一致）
    var nose = new THREE.Mesh(
      new THREE.ConeGeometry(0.11, 0.24, 10),
      ghostMat
    );
    nose.rotation.x = -Math.PI / 2;
    nose.position.set(0, 1.28, -0.42);
    group.add(nose);

    // 脚下光环
    var ring = new THREE.Mesh(
      new THREE.RingGeometry(0.34, 0.5, 28),
      new THREE.MeshBasicMaterial({
        color: 0x7dffb0, transparent: true, opacity: 0.32,
        side: THREE.DoubleSide, depthWrite: false
      })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.04;
    group.add(ring);

    scene.add(group);

    var ghost = {
      group: group,
      body: body,
      ring: ring,
      _t: 0,

      /** 设置幽灵姿态（世界坐标 + 朝向） */
      setPose: function (x, z, yaw) {
        group.position.x = x;
        group.position.z = z;
        group.rotation.y = yaw || 0;
      },

      /** 每帧动画（上下漂浮 / 光环呼吸） */
      update: function (dt) {
        this._t += dt;
        body.position.y = 1.05 + Math.sin(this._t * 2.6) * 0.07;
        var s = 1 + Math.sin(this._t * 3.2) * 0.12;
        ring.scale.set(s, s, s);
      },

      dispose: function () {
        if (scene) scene.remove(group);
        group.traverse(function (o) {
          if (o.geometry) o.geometry.dispose();
          if (o.material) o.material.dispose();
        });
      }
    };
    return ghost;
  }

  /* ------------------------------------------------------------
   * 导出
   * ---------------------------------------------------------- */
  MG.Replay = {
    SAMPLE_INTERVAL: SAMPLE_INTERVAL,
    LARGE_MAZE_INTERVAL: LARGE_MAZE_INTERVAL,
    MAX_FRAMES: MAX_FRAMES,
    pickSampleInterval: pickSampleInterval,
    MAX_REPLAYS: MAX_REPLAYS,
    makeKey: makeKey,
    createRecorder: createRecorder,
    save: save,
    load: load,
    loadFull: loadFull,
    sample: sample,
    createGhost: createGhost
  };

  /* BUG-078：向 MG.Storage 注册"腾空间"回调 —— 核心存档写不进去时，
     先温和裁到 3 条回放（MAX_REPLAYS/2）、仍不够再激进裁到 2 条（只删本模块自己的 key）。 */
  if (MG.Storage && typeof MG.Storage.registerReclaimer === 'function') {
    MG.Storage.registerReclaimer(function (aggressive) {
      prune(aggressive ? 2 : Math.max(2, Math.floor(MAX_REPLAYS / 2)));
    });
  }

})(window);
