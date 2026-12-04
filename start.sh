#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node &> /dev/null; then
  echo "❌ Node.js 未安装！请先装 Node 18+"
  exit 1
fi
if [ ! -f config.json ]; then
  echo "❌ config.json 不存在！"
  exit 1
fi
node index.mjs
