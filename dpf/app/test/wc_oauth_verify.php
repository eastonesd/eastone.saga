<?php
/**
 * 測試用：依 WooCommerce WC_REST_Authentication::check_oauth_signature 的算法驗證簽章。
 * 用法：php wc_oauth_verify.php <METHOD> <home_url> <request_path> <consumer_secret> <query_string>
 * 輸出 ok 或 bad。
 */
function wc_rest_urlencode_rfc3986( $value ) {
	return str_replace( array( '+', '%7E' ), array( ' ', '~' ), rawurlencode( $value ) );
}
function normalize_parameters( $parameters ) {
	$keys       = array_map( function ( $k ) { return wc_rest_urlencode_rfc3986( rawurldecode( $k ) ); }, array_keys( $parameters ) );
	$values     = array_map( function ( $v ) { return wc_rest_urlencode_rfc3986( rawurldecode( $v ) ); }, array_values( $parameters ) );
	return array_combine( $keys, $values );
}

list( , $method, $home, $request_path, $secret, $qs ) = $argv;
parse_str( $qs, $params );

$base_request_uri   = rawurlencode( rtrim( $home, '/' ) . '/' . ltrim( $request_path, '/' ) );
$consumer_signature = rawurldecode( str_replace( ' ', '+', $params['oauth_signature'] ) );
unset( $params['oauth_signature'] );
uksort( $params, 'strcmp' );
$params = normalize_parameters( $params );
$query_parameters = array();
foreach ( $params as $k => $v ) {
	$query_parameters[] = $k . '%3D' . $v;
}
$string_to_sign = strtoupper( $method ) . '&' . $base_request_uri . '&' . implode( '%26', $query_parameters );
$algo      = strtolower( str_replace( 'HMAC-', '', $params['oauth_signature_method'] ) );
$signature = base64_encode( hash_hmac( $algo, $string_to_sign, $secret . '&', true ) );
echo hash_equals( $signature, $consumer_signature ) ? 'ok' : 'bad';
