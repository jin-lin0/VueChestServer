const jwt = require("jsonwebtoken");
const User = require("../models/user");
const { BaseError } = require("sequelize");

function verifySecret() {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET 未配置");
  }
}

async function verifyAndLoad(authHeader, fields = [], relations = []) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    const e = new Error("未授权，请先登录");
    e.code = "UNAUTHORIZED";
    throw e;
  }

  const token = authHeader.split(" ")[1];
  if (!token) {
    const e = new Error("无效的令牌");
    e.code = "INVALID_TOKEN";
    throw e;
  }

  verifySecret();
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (!decoded.sessionId) {
    const e = new Error("登录会话已失效，请重新登录");
    e.code = "SESSION_REQUIRED";
    throw e;
  }
  // 用用户主键和会话主键同时约束关联，最多返回一行。保留左连接以区分禁用与撤销。
  const user = await User.findByPk(decoded.id, {
    attributes: ["id", "username", "role", "isActive", ...fields],
    include: [
      {
        association: "sessions",
        attributes: ["id", "lastActiveAt", "expiresAt"],
        where: { id: decoded.sessionId, revokedAt: null },
        required: false,
      },
      ...relations,
    ],
    subQuery: false,
  });
  if (!user || !user.isActive) {
    const e = new Error("账号不存在或已被禁用");
    e.code = "ACCOUNT_DISABLED";
    throw e;
  }
  const [session] = user.sessions;
  if (!session || session.expiresAt <= new Date()) {
    const e = new Error("登录会话已过期或被撤销");
    e.code = "SESSION_REVOKED";
    throw e;
  }
  if (Date.now() - new Date(session.lastActiveAt).getTime() > 5 * 60 * 1000) {
    session.update({ lastActiveAt: new Date() }).catch(() => {});
  }

  // 以数据库当前权限为准，避免角色变更后旧 Token 继续拥有管理员权限。
  return {
    account: user,
    identity: {
      ...decoded,
      id: user.id,
      username: user.username,
      role: user.role,
      sessionId: session.id,
    },
  };
}

// 登录校验读取的额外字段只交给指定路由，避免每个 API 都加载个人资料和安装列表。
function withAccountFields(fields, relations = []) {
  return async function authenticate(req, res, next) {
    try {
      const { account, identity } = await verifyAndLoad(
        req.headers.authorization,
        fields,
        relations,
      );
      req.user = identity;
      if (fields.length || relations.length) res.locals.account = account;
    } catch (error) {
      if (error instanceof BaseError) return databaseUnavailable(res, error);
      const code =
        error.code || (error.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "INVALID_TOKEN");
      return res.status(401).json({ error: error.message, code });
    }
    next();
  };
}

const authMiddleware = withAccountFields([]);

// 401 会让前端清除登录态，临时数据库故障不能作为会话失效处理。
function databaseUnavailable(res, error) {
  console.error("登录校验数据库异常", error.name);
  return res.status(503).json({
    success: false,
    error: "登录状态暂时无法校验，请稍后重试",
    code: "AUTH_DATABASE_UNAVAILABLE",
  });
}

async function optionalAuth(req, res, next) {
  try {
    const { identity } = await verifyAndLoad(req.headers.authorization);
    req.user = identity;
  } catch (error) {
    if (error instanceof BaseError) return databaseUnavailable(res, error);
  }
  next();
}

module.exports = { authMiddleware, optionalAuth, withAccountFields };
