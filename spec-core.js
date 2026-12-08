/**
 * SpecCore — 规格维度配置核心
 * ---------------------------------------------------------------
 * 解决一件事：把「糖度 = 标准糖/少糖/不另外加糖、冰量 = 热/正常冰/少冰」
 * 这种写死在两个页面各一遍的常量，收成一份可配置的模板。
 *
 * 为什么不塞进 bom-core.js：计算核心只管「物料 × 用量 → 热量」，
 * 规格是界面配置，两者没有依赖关系。混在一起，餐食接入时会被牵着走。
 *
 * 设计原则（与 bom-core.js 一致）：
 *   1. 只认维度，不认行业 —— 饮品有糖度冰量，餐食有份量辣度，结构一样。
 *   2. 脏数据不静默 —— 云端模板被商家改坏了，归一化时修掉并留下痕迹。
 *   3. 归一化必须幂等 —— 反复调用结果不变。
 *
 * 对外接口：
 *   SpecCore.TEMPLATES              内置模板（drink 等）
 *   SpecCore.normalize(t)           容错归一化，返回 {id,name,dims}
 *   SpecCore.active(t)              归一化 + 过滤掉停用维度
 *   SpecCore.defaults(t)            { dimKey: 默认值 }
 *   SpecCore.fromLegacy(item, t)    老数据（sugar/ice 平铺字段）→ specs
 *   SpecCore.pick(t, specs)         把外部传入的 specs 收敛到合法值
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SpecCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ============================================================
   * 内置模板
   * ------------------------------------------------------------
   * enabled 是「行业模板 → 商家」那一层的默认开关；
   * 商家后台只读维度本身，只能改启用/停用和默认值（方案 B）。
   * ============================================================ */
  var TEMPLATES = {
    drink: {
      id: 'drink',
      name: '饮品',
      dims: [
        { key: 'sugar', label: '糖度', note: '只记录做法，不改已标热量',
          options: ['标准糖', '少糖', '不另外加糖'], def: '标准糖', enabled: true },
        { key: 'ice', label: '冰量', note: '热走热配方；冰走冰配方 + 冰块',
          options: ['热', '正常冰', '少冰'], def: '正常冰', enabled: true }
      ]
    },
    /* 餐食模板：按真实面馆/小吃的点单习惯定，不是拍脑袋想的。
       依据（2026-12 查证）：
         · 重庆小面的点单顺序是「带汤还是干拌 → 辣不辣麻不麻 → 份量 → 加料」；
         · 兰州牛肉面多一层「面条粗细」（毛细/细/二细/韭叶/大面）。
       两者都是「做法」，免费、不改价格，正好落在这一层。
       「加料」（卤蛋+2 元、加肉+10 元）带价格、带热量，不属于这里，见 M2 加料层。 */
    meal: {
      id: 'meal',
      name: '餐食（面 / 饭）',
      dims: [
        { key: 'portion', label: '份量', note: '只记录做法，不改已标热量',
          options: ['小份', '标准份', '大份'], def: '标准份', enabled: true },
        { key: 'style', label: '干湿', note: '带汤还是干拌，只记录做法',
          options: ['带汤', '干拌'], def: '带汤', enabled: true },
        { key: 'spicy', label: '辣度', note: '只记录做法',
          options: ['不辣', '微辣', '中辣', '特辣'], def: '微辣', enabled: true },
        { key: 'noodle', label: '面条粗细', note: '只有拉面店用得上，默认关掉',
          options: ['毛细', '细', '二细', '韭叶', '宽面'], def: '细', enabled: false }
      ]
    }
  };

  var WARN = [];

  function warn(type, msg) {
    WARN.push({ type: type, message: msg });
  }

  function str(v) {
    return v == null ? '' : String(v).trim();
  }

  /* ============================================================
   * 归一化：把任意来源的模板（云端 / localStorage / 手改 JSON）
   * 收敛成能安全渲染的结构。修不动的，退回内置饮品模板。
   * ============================================================ */
  function normalize(t, opts) {
    opts = opts || {};
    var fallback = TEMPLATES[(opts.fallback && TEMPLATES[opts.fallback]) ? opts.fallback : 'drink'];
    if (!t || typeof t !== 'object') return clone(fallback);
    var raw = Array.isArray(t.dims) ? t.dims : [];
    var dims = [];
    var seen = {};

    raw.forEach(function (d, i) {
      if (!d || typeof d !== 'object') return;
      var key = str(d.key);
      if (!key) { warn('dim-no-key', '第 ' + (i + 1) + ' 个规格维度没有 key，已跳过'); return; }
      if (seen[key]) { warn('dim-dup', '规格维度 key 重复：' + key + '，只保留第一个'); return; }

      var opts2 = [];
      (Array.isArray(d.options) ? d.options : []).forEach(function (o) {
        var v = str(o);
        if (v && opts2.indexOf(v) < 0) opts2.push(v);
      });
      if (!opts2.length) { warn('dim-no-options', '维度「' + (str(d.label) || key) + '」没有有效选项，已跳过'); return; }

      var def = str(d.def);
      if (!def || opts2.indexOf(def) < 0) {
        if (def) warn('bad-default', '维度「' + key + '」的默认值「' + def + '」不在选项里，改用第一个');
        def = opts2[0];
      }

      seen[key] = true;
      dims.push({
        key: key,
        label: str(d.label) || key,
        note: str(d.note),
        options: opts2,
        def: def,
        enabled: d.enabled !== false
      });
    });

    if (!dims.length) {
      warn('empty-template', '模板里没有一个可用维度，已退回内置模板');
      return clone(fallback);
    }
    return { id: str(t.id) || fallback.id, name: str(t.name) || fallback.name, dims: dims };
  }

  function clone(t) {
    return { id: t.id, name: t.name, dims: t.dims.map(function (d) {
      return { key: d.key, label: d.label, note: d.note, options: d.options.slice(), def: d.def, enabled: d.enabled };
    }) };
  }

  /* 归一化 + 只留启用的维度。启用维度为 0 时，说明商家把规格全关了，
     这是合法状态 —— 这店就是不需要选规格，不该被强行塞回默认。 */
  function active(t, opts) {
    var n = normalize(t, opts);
    return { id: n.id, name: n.name, dims: n.dims.filter(function (d) { return d.enabled; }) };
  }

  function defaults(t, opts) {
    var out = {};
    active(t, opts).dims.forEach(function (d) { out[d.key] = d.def; });
    return out;
  }

  /* 老订单里是平铺的 sugar / ice 字段，转成通用 specs。
     认不出来的维度直接忽略，不硬塞。 */
  function fromLegacy(item, t, opts) {
    var out = {};
    if (!item) return out;
    active(t, opts).dims.forEach(function (d) {
      var v = str(item[d.key]);
      if (v && d.options.indexOf(v) >= 0) out[d.key] = v;
    });
    return out;
  }

  /* 外部传进来的 specs 可能是脏的（旧选项、手改、undefined），
     收敛成「合法值 or 默认值」。这一步保证渲染时永远能选中一个。 */
  function pick(t, specs, opts) {
    var out = {};
    active(t, opts).dims.forEach(function (d) {
      var v = str(specs && specs[d.key]);
      out[d.key] = (v && d.options.indexOf(v) >= 0) ? v : d.def;
    });
    return out;
  }

  /* 稳定的规格串：dim 顺序按字典序，商家调维度顺序不会让同一杯变成两个 key */
  function serialize(t, specs, opts) {
    var s = pick(t, specs, opts);
    var dims = active(t, opts).dims.slice().sort(function (a, b) {
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    if (!dims.length) return '';
    return dims.map(function (d) { return d.key + '=' + s[d.key]; }).join(';');
  }

  /* 展示用：按模板顺序把已选值串起来，空值跳过 */
  function describe(t, specs, opts, sep) {
    var s = pick(t, specs, opts);
    return active(t, opts).dims
      .map(function (d) { return s[d.key]; })
      .filter(Boolean)
      .join(sep || ' · ');
  }

  /* ============================================================
   * 配方按「冰量」档位切换
   * ------------------------------------------------------------
   * 一款产品可以分别配「热配方」和「冰配方」；冰配方含「冰块」这个真实
   * 配料（0 热量、有成本），正常冰 / 少冰对应不同冰块量。
   * recipe = { hot:[{ingId,qty,role}…],
   *            cold:{ base:[…], ice:{ "正常冰":{ingId,qty}, "少冰":{ingId,qty} } } }
   * 老数据没有 recipe 字段时，把 items 数组当热配方回退，保证旧页面不炸。
   * ============================================================ */
  function recipeOf(p){
    var it = p && p.items;
    if (it && typeof it === 'object' && !Array.isArray(it)) return it;
    var arr = Array.isArray(it) ? it : [];
    return { hot: arr, cold: { base: arr, ice: null }, opts: [] };
  }
  function recipeItems(p, ice){
    var r = recipeOf(p);
    var arr = (ice === '热' ? r.hot : (r.cold && r.cold.base)) || [];
    var rows = arr.slice();
    if (ice !== '热'){
      var e = r.cold && r.cold.ice ? r.cold.ice[ice] : null;
      if (e && e.ingId && (+e.qty || 0) > 0) rows.push({ ingId: e.ingId, qty: +e.qty, role: 'ice' });
    }
    return rows;
  }
  /* 产品级可选档位：存 items.opts，没配就退回模板 ice 维度的全部选项 */
  function iceOptionsOf(t, p){
    var dims = active(t).dims, dim = null, i;
    for (i = 0; i < dims.length; i++){ if (dims[i].key === 'ice'){ dim = dims[i]; break; } }
    var all = dim ? dim.options.slice() : [];
    var r = recipeOf(p);
    if (Array.isArray(r.opts) && r.opts.length){
      var kept = [];
      r.opts.forEach(function (o){ if (all.indexOf(o) >= 0 && kept.indexOf(o) < 0) kept.push(o); });
      return kept.length ? kept : all;
    }
    return all;
  }
  function defaultIce(t, p, specs){
    var opts = iceOptionsOf(t, p);
    if (!opts.length) return '';
    var v = specs && specs.ice;
    if (v && opts.indexOf(v) >= 0) return v;
    var dims = active(t).dims, i;
    for (i = 0; i < dims.length; i++){
      if (dims[i].key === 'ice' && opts.indexOf(dims[i].def) >= 0) return dims[i].def;
    }
    return opts[0];
  }

  /* 产品级甜度档位：存 items.sugarOpts，没配就退回模板 sugar 维度的全部选项。
     与冰量档位（items.opts）同构，只是字段名不同，避免混淆。 */
  function sugarOptionsOf(t, p){
    var dims = active(t).dims, dim = null, i;
    for (i = 0; i < dims.length; i++){ if (dims[i].key === 'sugar'){ dim = dims[i]; break; } }
    var all = dim ? dim.options.slice() : [];
    var r = recipeOf(p);
    if (Array.isArray(r.sugarOpts) && r.sugarOpts.length){
      var kept = [];
      r.sugarOpts.forEach(function (o){ if (all.indexOf(o) >= 0 && kept.indexOf(o) < 0) kept.push(o); });
      return kept.length ? kept : all;
    }
    return all;
  }
  function defaultSugar(t, p, specs){
    var opts = sugarOptionsOf(t, p);
    if (!opts.length) return '';
    var v = specs && specs.sugar;
    if (v && opts.indexOf(v) >= 0) return v;
    var dims = active(t).dims, i;
    for (i = 0; i < dims.length; i++){
      if (dims[i].key === 'sugar' && opts.indexOf(dims[i].def) >= 0) return dims[i].def;
    }
    return opts[0];
  }

  function warnings() { return WARN.slice(); }
  function clearWarnings() { WARN.length = 0; }

  return {
    TEMPLATES: TEMPLATES,
    DEFAULT: TEMPLATES.drink,
    normalize: normalize,
    active: active,
    defaults: defaults,
    fromLegacy: fromLegacy,
    pick: pick,
    serialize: serialize,
    describe: describe,
    recipeOf: recipeOf,
    recipeItems: recipeItems,
    iceOptionsOf: iceOptionsOf,
    defaultIce: defaultIce,
    sugarOptionsOf: sugarOptionsOf,
    defaultSugar: defaultSugar,
    warnings: warnings,
    clearWarnings: clearWarnings
  };
});
