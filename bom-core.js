/**
 * BomCore — 物料清单（BOM）热量计算核心
 * ---------------------------------------------------------------
 * 定位：一个纯函数模块。无 DOM、无框架、无网络、无副作用。
 *      浏览器可直接 <script> 引入，Node 可 require。
 *
 * 为什么单独抽出来：
 *   饮品端（配料 × 用量）和餐食端（食材 × 用量）本质是同一个运算——
 *   「若干物料按若干用量相加」。把它从 UI 里剥离，M1 的物料引擎
 *   和家庭版的热量页就能共用同一份实现，避免两套算法算出两个数。
 *
 * 三条设计约束：
 *   1. 只认物料，不认行业。没有「咖啡」「菜谱」这类业务词。
 *   2. 所有口径（吸油率、模糊用量默认值）走 rules 注入，不写死。
 *   3. 算不出、算不准的地方不静默吞掉，全部进 flags 暴露出来。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BomCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ============================================================
   * 一、默认口径
   * 全部可被 opts.rules 覆盖。调用方不传就按这套走。
   * ============================================================ */
  var DEFAULT_RULES = {
    // 模糊用量：菜谱写「适量/少许」时，按固定值估算而不是跳过
    amountOfVague: { '适量': 10, '少许': 1 },
    // 炸制用油：只算被食材吸走的那部分，其余回锅倒掉
    oilAbsorbRatio: 0.10,
    // 判断「炸制」的备注关键词
    fryHint: '炸',
    // 只有 role === 'oil' 的物料才套用吸油率
    oilRole: 'oil',
    // 结果保留小数位
    precision: 4
  };

  /* ============================================================
   * 二、物料规范化
   * 同时兼容中文业务字段和 snake_case 两种写法，
   * 方便直接吃 Supabase 出来的行，也方便吃 JSON 文件。
   * ============================================================ */
  function pick(obj) {
    for (var i = 1; i < arguments.length; i++) {
      var k = arguments[i];
      if (obj[k] !== undefined && obj[k] !== null) return obj[k];
    }
    return undefined;
  }

  function normalizeMaterial(raw) {
    // 热量要区分「明确填了 0」和「根本没填」——
    // 盐、清水填 0 是事实，漏填 0 是数据事故，两者不能混成一个 flag。
    var rawKcal = pick(raw, 'kcal', 'kcal_per_100g', 'kcalPer100g', 'kJ');
    var kcalKnown = rawKcal !== undefined && rawKcal !== '' && rawKcal !== null;
    var m = {
      kcalKnown: kcalKnown,
      id: pick(raw, 'id', 'name', '物料名', '食材名'),
      aliases: pick(raw, 'aliases', 'alias', '别名') || [],
      group: pick(raw, 'group', 'cat', 'category', '分组', '分类') || '其他',
      segment: pick(raw, 'segment', '段落'),        // 聚合展示用；空则退回 group
      role: pick(raw, 'role', '角色') || '',         // 'oil' 会触发吸油率规则
      kcal: Number(rawKcal || 0),
      // 可食部比例：带骨/带壳 < 1；缺省视为全部可食
      edible: Number(pick(raw, 'edible', 'edible_ratio', '可食部') == null ? 1
        : pick(raw, 'edible', 'edible_ratio', '可食部')),
      // 每毫升克重：仅「毫升」计量时需要；缺省 1（即 1ml ≈ 1g）
      density: Number(pick(raw, 'density', '密度') || 1),
      // 单个重量：仅「个 / 条」计量时需要
      perItem: Number(pick(raw, 'perItem', 'per_item_g', '单个重量') || 0)
    };
    if (!m.id) throw new Error('BomCore: 物料缺少 id/name');
    return m;
  }

  /**
   * 建立物料索引。别名会被一并注册，但不会覆盖已有主键，
   * 避免「鸡翅中」被后面的物料抢走。
   */
  function buildCatalog(list) {
    var byId = Object.create(null);
    var all = [];
    (list || []).forEach(function (raw) {
      var m = normalizeMaterial(raw);
      if (!byId[m.id]) byId[m.id] = m;
      all.push(m);
      (m.aliases || []).forEach(function (a) {
        if (a && !byId[a]) byId[a] = m;
      });
    });
    return {
      all: all,
      get: function (name) { return byId[name] || null; },
      has: function (name) { return !!byId[name]; }
    };
  }

  /* ============================================================
   * 三、单位换算
   * 克 / 毫升 / 个 / 条 → 克。返回 null 表示换算不了。
   * ============================================================ */
  function toGrams(amount, unit, mat) {
    var n = Number(amount);
    if (!isFinite(n)) return null;
    switch (unit) {
      case '克': case 'g': case 'gram':
        return n;
      case '毫升': case 'ml': case 'mL':
        return n * (mat.density || 1);
      case '个': case '条': case '只': case '片': case '份':
        return mat.perItem > 0 ? n * mat.perItem : null;
      default:
        return null;
    }
  }

  /* ============================================================
   * 四、主计算
   * ============================================================
   * @param {Array}  lines   BOM 行 [{ id, amount, unit, note }]
   * @param {Object} catalog buildCatalog() 的返回值
   * @param {Object} opts    { serving: 份数, rules: {} }
   * @returns {Object}       { total, serving, perServing, items, segments, flags, version }
   */
  function compute(lines, catalog, opts) {
    opts = opts || {};
    var rules = Object.assign({}, DEFAULT_RULES, opts.rules || {});
    var serving = Number(opts.serving) > 0 ? Number(opts.serving) : 1;
    var P = Math.pow(10, rules.precision);

    var items = [];
    var flags = [];
    var total = 0;

    (lines || []).forEach(function (ln, i) {
      var key = ln.id || ln.name || ln.名称;
      var mat = catalog.get(key);

      if (!mat) {
        flags.push({ type: 'unmatched', at: i, id: key, msg: '物料表里找不到这一项' });
        return;
      }

      var amount = ln.amount !== undefined ? ln.amount : ln.用量;
      var unit = ln.unit || ln.单位;
      var note = ln.note || ln.备注 || '';
      var estimated = false;

      // 模糊用量：不跳过，给一个可追溯的估算值
      if (amount === null || amount === undefined || amount === '') {
        var vague = String(unit || '');
        var guess = rules.amountOfVague[vague];
        if (guess === undefined) {
          flags.push({ type: 'vague', at: i, id: mat.id, unit: unit, msg: '模糊用量没有对应规则' });
          return;
        }
        amount = guess;
        unit = '克';          // 模糊用量统一按克，误差可忽略（≤数克）
        estimated = true;
      }

      var grams = toGrams(amount, unit, mat);
      if (grams === null) {
        flags.push({
          type: 'unit', at: i, id: mat.id, unit: unit,
          msg: '单位无法换算（可能缺少单个重量）'
        });
        return;
      }

      // 炸制用油：只计被吸收的部分
      var absorb = 1;
      if (mat.role === rules.oilRole && note && String(note).indexOf(rules.fryHint) >= 0) {
        absorb = rules.oilAbsorbRatio;
      }

      var edible = isFinite(mat.edible) ? mat.edible : 1;
      var kcal = grams * absorb * edible * mat.kcal / 100;

      // 只有「物料表里压根没填热量」才算事故；盐、清水的 0 是事实
      if (kcal === 0 && grams > 0 && !mat.kcalKnown) {
        flags.push({ type: 'missing-kcal', at: i, id: mat.id, msg: '物料缺少热量数据，按 0 计入' });
      }

      total += kcal;
      items.push({
        at: i,                       // 原始行号，供调用方还原顺序
        id: mat.id,
        group: mat.group,
        segment: mat.segment || mat.group,
        raw: { amount: Number(amount), unit: unit },
        grams: Math.round(grams * absorb * P) / P,
        kcal: Math.round(kcal * P) / P,
        estimated: estimated,
        absorbed: absorb < 1
      });
    });

    var T = total || 1;
    items.forEach(function (it) {
      it.ratio = Math.round((it.kcal / T) * 1000) / 10;   // 百分比，保留 1 位
    });
    items.sort(function (a, b) { return b.kcal - a.kcal; });

    // 分段聚合：按 segment 合并，顺序沿用首次出现顺序
    var segMap = Object.create(null);
    var segOrder = [];
    items.forEach(function (it) {
      if (!(it.segment in segMap)) {
        segMap[it.segment] = 0;
        segOrder.push(it.segment);
      }
      segMap[it.segment] += it.kcal;
    });
    var segments = segOrder.map(function (k) {
      return {
        key: k,
        kcal: Math.round(segMap[k] * P) / P,
        ratio: Math.round((segMap[k] / T) * 1000) / 10
      };
    });

    return {
      total: Math.round(total * P) / P,
      serving: serving,
      perServing: Math.round((total / serving) * P) / P,
      items: items,
      segments: segments,
      flags: flags,
      version: '1.0.0'
    };
  }

  /* ============================================================
   * 五、便捷封装：直接把「一道菜」或「一个产品配方」算完
   * ============================================================ */
  function computeRecipe(recipe, catalog, opts) {
    var lines = recipe.ingredients || recipe.配方 || recipe.lines || [];
    opts = Object.assign({}, opts || {});
    if (!opts.serving) {
      // 支持「2–3 人份」这类写法：取区间中值
      var s = String(recipe.serving || recipe.份量 || '1');
      var m = s.match(/(\d+)\s*[–\-~到至]\s*(\d+)/);
      opts.serving = m ? (Number(m[1]) + Number(m[2])) / 2 : (parseFloat(s) || 1);
    }
    var r = compute(lines, catalog, opts);
    r.name = recipe.name || recipe.菜名 || '';
    return r;
  }

  return {
    version: '1.0.0',
    DEFAULT_RULES: DEFAULT_RULES,
    buildCatalog: buildCatalog,
    normalizeMaterial: normalizeMaterial,
    toGrams: toGrams,
    compute: compute,
    computeRecipe: computeRecipe
  };
});
