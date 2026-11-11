<?php
/**
 * AIDPF 商店設定（由 setup.sh 以 wp eval-file 執行，可重複執行）
 *
 * 1. 建立受保護的數位商品資料夾（只能經 WooCommerce 付款後的下載連結取得）
 * 2. 登記為 WooCommerce「核准的下載目錄」
 * 3. 建立整合服務專用的 REST API 金鑰，存到網站外無法讀取的私有資料夾
 * 4. 數位商品下載設定、測試用的銀行轉帳付款方式
 */

if ( ! function_exists( 'WC' ) ) {
	WP_CLI::error( 'WooCommerce 尚未啟用' );
}

// ── 1. 受保護的數位商品資料夾 ─────────────────────────────
// 自行建立，不依賴 WooCommerce 的內部函式（WC_Install::create_files 在部分版本於命令列執行會拋出例外）
$upload = wp_upload_dir();
if ( ! empty( $upload['error'] ) ) {
	WP_CLI::error( '無法取得上傳資料夾：' . $upload['error'] );
}
$protected = $upload['basedir'] . '/woocommerce_uploads';
$files_dir = $protected . '/aidpf';
if ( ! wp_mkdir_p( $files_dir ) ) {
	WP_CLI::error( '無法建立數位商品資料夾：' . $files_dir );
}
// 禁止直接以網址存取，只能經 WooCommerce 付款後的下載連結取得（與 WooCommerce 自己的設定相同）
foreach ( array( $protected, $files_dir ) as $dir ) {
	if ( ! file_exists( $dir . '/.htaccess' ) ) {
		file_put_contents( $dir . '/.htaccess', "deny from all\n" );
	}
	if ( ! file_exists( $dir . '/index.html' ) ) {
		file_put_contents( $dir . '/index.html', '' );
	}
}
// 整合服務（不同的系統帳號）需要寫入這個資料夾；外部仍無法直接讀取
@chmod( $files_dir, 0777 );
WP_CLI::log( '  數位商品資料夾已就緒' );

// ── 2. 核准的下載目錄 ──────────────────────────────────────
$files_url = $upload['baseurl'] . '/woocommerce_uploads/aidpf/';
try {
	$register = wc_get_container()->get( \Automattic\WooCommerce\Internal\ProductDownloads\ApprovedDirectories\Register::class );
	$register->add_approved_directory( $files_url, true );
	WP_CLI::log( '  已登記核准的下載目錄：' . $files_url );
} catch ( Throwable $e ) {
	WP_CLI::warning( '無法登記核准的下載目錄：' . $e->getMessage() );
}

// ── 3. 整合服務專用的 REST API 金鑰 ────────────────────────
$private_dir = WP_CONTENT_DIR . '/aidpf-private';
wp_mkdir_p( $private_dir );
file_put_contents( $private_dir . '/.htaccess', "Require all denied\n" );
file_put_contents( $private_dir . '/index.php', "<?php // 禁止瀏覽\n" );

global $wpdb;
$table    = $wpdb->prefix . 'woocommerce_api_keys';
$desc     = 'AIDPF 整合服務（自動建立，請勿刪除）';
$key_file = $private_dir . '/wc-api.php';

$valid = false;
if ( file_exists( $key_file ) ) {
	$lines = file( $key_file, FILE_IGNORE_NEW_LINES );
	$data  = json_decode( $lines[1] ?? '', true );
	if ( ! empty( $data['consumer_key'] ) ) {
		$valid = (bool) $wpdb->get_var(
			$wpdb->prepare( "SELECT key_id FROM {$table} WHERE consumer_key = %s", wc_api_hash( $data['consumer_key'] ) )
		);
	}
}

if ( $valid ) {
	WP_CLI::log( '  整合服務 API 金鑰已存在，沿用' );
} else {
	$admin = get_user_by( 'login', (string) getenv( 'WP_ADMIN_USER' ) );
	if ( ! $admin ) {
		$admins = get_users( array( 'role' => 'administrator', 'number' => 1 ) );
		$admin  = $admins[0] ?? null;
	}
	if ( ! $admin ) {
		WP_CLI::error( '找不到 WordPress 管理員帳號，無法建立 API 金鑰' );
	}
	$wpdb->delete( $table, array( 'description' => $desc ) );
	$consumer_key    = 'ck_' . wc_rand_hash();
	$consumer_secret = 'cs_' . wc_rand_hash();
	$wpdb->insert(
		$table,
		array(
			'user_id'         => $admin->ID,
			'description'     => $desc,
			'permissions'     => 'read_write',
			'consumer_key'    => wc_api_hash( $consumer_key ),
			'consumer_secret' => $consumer_secret,
			'truncated_key'   => substr( $consumer_key, -7 ),
		),
		array( '%d', '%s', '%s', '%s', '%s', '%s' )
	);
	// 第一行讓網頁伺服器即使誤讀也不會輸出內容；第二行是整合服務讀取的設定
	file_put_contents(
		$key_file,
		"<?php exit; ?>\n" . wp_json_encode(
			array(
				'consumer_key'    => $consumer_key,
				'consumer_secret' => $consumer_secret,
				'store_url'       => home_url(),
				'files_url'       => $files_url,
			)
		) . "\n"
	);
	@chmod( $key_file, 0644 );
	WP_CLI::log( '  已建立整合服務 API 金鑰' );
}

// ── 4. 下載與付款設定 ──────────────────────────────────────
update_option( 'woocommerce_file_download_method', 'force' );          // 由 WooCommerce 傳送檔案，不暴露真實路徑
update_option( 'woocommerce_downloads_grant_access_after_payment', 'yes' ); // 付款完成才開放下載

// 測試用付款方式：銀行轉帳（訂單成立後由管理者手動標記完成，才會開放下載）
$bacs = get_option( 'woocommerce_bacs_settings', array() );
if ( ! is_array( $bacs ) ) {
	$bacs = array();
}
if ( ( $bacs['enabled'] ?? 'no' ) !== 'yes' ) {
	$bacs['enabled']     = 'yes';
	$bacs['title']       = $bacs['title'] ?? '銀行轉帳';
	$bacs['description'] = $bacs['description'] ?? '下單後請依指示轉帳，確認入帳後即可下載商品。';
	update_option( 'woocommerce_bacs_settings', $bacs );
	WP_CLI::log( '  已啟用測試用付款方式：銀行轉帳' );
}

WP_CLI::success( 'AIDPF 商店設定完成' );
