#!/bin/sh
# 一次性安裝 WordPress + WooCommerce + 綠界官方外掛。可重複執行，已完成的步驟會略過。
set -eu

: "${WP_ADMIN_USER:?請在 .env 設定 WP_ADMIN_USER}"
: "${WP_ADMIN_PASSWORD:?請在 .env 設定 WP_ADMIN_PASSWORD}"
: "${WP_ADMIN_EMAIL:?請在 .env 設定 WP_ADMIN_EMAIL}"
WP_URL="${WP_PUBLIC_URL:-http://localhost:8080}"
WP_TITLE="${WP_SITE_TITLE:-AIDPF 測試商店}"

cd /var/www/html

echo "▶ 等待 WordPress 檔案就緒…"
i=0
until [ -f wp-config.php ]; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && { echo "✖ 60 秒內找不到 wp-config.php，請確認 wordpress 服務已啟動"; exit 1; }
  sleep 1
done

if wp core is-installed 2>/dev/null; then
  echo "✔ WordPress 已安裝，略過"
else
  echo "▶ 安裝 WordPress…"
  wp core install --url="$WP_URL" --title="$WP_TITLE" \
    --admin_user="$WP_ADMIN_USER" --admin_password="$WP_ADMIN_PASSWORD" \
    --admin_email="$WP_ADMIN_EMAIL" --skip-email
fi

echo "▶ 設定繁體中文介面…"
wp language core install zh_TW --activate || echo "⚠ 語言包下載失敗，可稍後在後台安裝"

echo "▶ 設定固定網址（REST API 需要）…"
wp rewrite structure '/%postname%/' --hard

install_plugin() {
  slug="$1"; version="$2"
  if wp plugin is-installed "$slug"; then
    echo "✔ $slug 已安裝"
  elif [ -n "$version" ]; then
    wp plugin install "$slug" --version="$version"
  else
    wp plugin install "$slug"
  fi
  wp plugin activate "$slug"
}

install_plugin woocommerce "${WOOCOMMERCE_VERSION:-}"
install_plugin ecpay-ecommerce-for-woocommerce "${ECPAY_PLUGIN_VERSION:-}"

echo "▶ 設定商店基本資料（新台幣、台灣）…"
wp option update woocommerce_currency TWD
wp option update woocommerce_default_country TW
wp option update woocommerce_price_num_decimals 0

echo "▶ 設定數位商品下載與整合服務連線…"
wp eval-file /aidpf-setup.php

echo ""
echo "✔ 完成。已安裝版本："
wp core version --extra
wp plugin list --name=woocommerce,ecpay-ecommerce-for-woocommerce --fields=name,status,version
echo ""
echo "請把上面的版本號填回 .env 的 WOOCOMMERCE_VERSION / ECPAY_PLUGIN_VERSION，之後重建時就會鎖定同一版本。"
