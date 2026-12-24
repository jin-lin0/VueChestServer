const { AsyncLocalStorage } = require("node:async_hooks");
const onHeaders = require("on-headers");
const { isAdmin } = require("./superAdmin");

// 同一进程可以交错处理多个请求。只记录截至响应头发出的计时，不收集 SQL 或参数。
function requestTiming(sequelize) {
  const context = new AsyncLocalStorage();
  sequelize.addHook("beforePoolAcquire", (options) => {
    context.getStore()?.starts.set(options, performance.now());
  });
  sequelize.addHook("afterPoolAcquire", (_connection, options) => {
    const stats = context.getStore();
    const start = stats?.starts.get(options);
    if (start !== undefined) {
      stats.maxAcquire = Math.max(stats.maxAcquire, performance.now() - start);
      stats.starts.delete(options);
    }
  });
  sequelize.addHook("beforeQuery", (_options, query) => {
    context.getStore()?.starts.set(query, performance.now());
  });
  sequelize.addHook("afterQuery", (_options, query) => {
    const stats = context.getStore();
    const start = stats?.starts.get(query);
    if (start !== undefined) {
      stats.sql += performance.now() - start;
      stats.count++;
      stats.starts.delete(query);
    }
  });

  return (req, res, next) => {
    const started = performance.now();
    const stats = { starts: new WeakMap(), maxAcquire: 0, sql: 0, count: 0 };
    onHeaders(res, () => {
      const timings = [`app;dur=${(performance.now() - started).toFixed(1)}`];
      if (isAdmin(req.user)) {
        // 只统计已完成的操作。并发查询的时间有重叠，累计值可能高于 app。
        timings.push(`pool;dur=${stats.maxAcquire.toFixed(1)};desc="Max acquire"`);
        const unit = stats.count === 1 ? "query" : "queries";
        timings.push(`sql;dur=${stats.sql.toFixed(1)};desc="${stats.count} ${unit}"`);
      }
      res.append("Server-Timing", timings.join(", "));
    });
    return context.run(stats, next);
  };
}

module.exports = { requestTiming };
