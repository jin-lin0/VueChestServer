#!/bin/zsh -l
# Finder 双击时工作目录不固定，始终从当前仓库加载配置。
cd "${0:A:h}/../.." || exit 1
if ! command -v node >/dev/null && [[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]]; then
  source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
fi
exec node scripts/site-login/index.js lobsterai
