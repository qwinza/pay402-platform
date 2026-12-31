use std::str::FromStr;

use alloy_primitives::{Address, B256, U256};
use pay402_core::{
    classify_mcp_payload, compute_nonce, compute_request_hash, decode_base64_json,
    encode_base64_json, parse_signature_vrs, verify_receive_with_authorization,
    Eip3009Authorization, Eip3009DomainConfig, Eip3009Error, ExpectedAuthorization, McpParseError,
    MicroUsdc, MoneyError, PaymentProof, ProtocolError, DEFAULT_USDC_EIP712_NAME,
    DEFAULT_USDC_EIP712_VERSION, MAX_FEE_BPS, MAX_PAYMENT_HEADER_BYTES, PROTOCOL_VERSION,
};
use proptest::prelude::*;

/// secp256k1 curve order N.
const SECP256K1_N: U256 = U256::from_be_bytes([
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
    0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
]);

/// Upper bound for canonical low-s secp256k1 signatures (N / 2).
const SECP256K1_N_HALF: U256 = U256::from_be_bytes([
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
]);

fn sample_domain() -> Eip3009DomainConfig {
    Eip3009DomainConfig {
        name: DEFAULT_USDC_EIP712_NAME.to_owned(),
        version: DEFAULT_USDC_EIP712_VERSION.to_owned(),
        chain_id: 84_532,
        usdc_address: Address::from_str("0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9")
            .expect("valid usdc"),
    }
}

fn sample_expected() -> ExpectedAuthorization {
    ExpectedAuthorization {
        network: "base-sepolia".to_owned(),
        splitter: Address::from_str("0x1111111111111111111111111111111111111111")
            .expect("valid splitter"),
        provider: Address::from_str("0x2222222222222222222222222222222222222222")
            .expect("valid provider"),
        amount_micro_usdc: MicroUsdc::new(1_000_000),
        fee_bps: 150,
        request_hash: compute_request_hash("POST", "/p/fuzz", None, b"{}"),
        salt: B256::from([0x42u8; 32]),
    }
}

fn mcp_fuzz_input_strategy() -> impl Strategy<Value = Vec<u8>> {
    prop_oneof![
        // Arbitrary raw bytes (covers invalid UTF-8 and random binary inputs).
        proptest::collection::vec(any::<u8>(), 0..4096),
        // Arbitrary UTF-8 strings.
        ".{0,1024}".prop_map(|s| s.into_bytes()),
        // Deeply nested JSON objects (1..600 levels).
        (1usize..600).prop_map(|depth| {
            let mut buf = String::with_capacity(depth * 7 + 1);
            for _ in 0..depth {
                buf.push_str("{\"a\":");
            }
            buf.push('1');
            for _ in 0..depth {
                buf.push('}');
            }
            buf.into_bytes()
        }),
        // JSON-RPC batch arrays of varying lengths.
        (0usize..64).prop_map(|count| {
            let items = (0..count)
                .map(|i| format!("{{\"jsonrpc\":\"2.0\",\"id\":{i},\"method\":\"tools/list\"}}"))
                .collect::<Vec<_>>()
                .join(",");
            format!("[{items}]").into_bytes()
        }),
    ]
}

fn random_sig_string_strategy() -> impl Strategy<Value = String> {
    prop_oneof![
        ".{0,200}",
        proptest::collection::vec(any::<u8>(), 0..100)
            .prop_map(|bytes| format!("0x{}", hex::encode(bytes))),
        proptest::collection::vec(any::<u8>(), 65..=65)
            .prop_map(|bytes| format!("0x{}", hex::encode(bytes))),
    ]
}

fn high_s_signature_strategy() -> impl Strategy<Value = ([u8; 32], [u8; 32], u8)> {
    (
        any::<[u8; 32]>(),
        any::<[u8; 32]>(),
        prop_oneof![Just(27u8), Just(28u8), Just(0u8), Just(1u8)],
    )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2500))]

    #[test]
    fn prop_split_fee_valid_bps_conserves_value(
        amount in any::<u64>(),
        fee_bps in 0u16..=MAX_FEE_BPS,
    ) {
        let micro = MicroUsdc::new(amount);
        let (provider, fee) = micro.split_fee(fee_bps).expect("valid fee_bps must succeed");
        let expected_fee = u64::try_from((u128::from(amount) * u128::from(fee_bps)) / 10_000)
            .expect("fee fits in u64");
        prop_assert_eq!(fee.as_u64(), expected_fee);
        prop_assert!(fee <= micro);
        prop_assert_eq!(provider.checked_add(fee), Ok(micro));
    }

    #[test]
    fn prop_split_fee_invalid_bps_always_errors(
        amount in any::<u64>(),
        fee_bps in (MAX_FEE_BPS + 1)..=u16::MAX,
    ) {
        let micro = MicroUsdc::new(amount);
        let res = micro.split_fee(fee_bps);
        let is_out_of_range = matches!(
            res,
            Err(MoneyError::FeeBpsOutOfRange { fee_bps: actual, max_fee_bps: MAX_FEE_BPS })
                if actual == fee_bps
        );
        prop_assert!(is_out_of_range, "expected FeeBpsOutOfRange({fee_bps}), got {res:?}");
    }

    #[test]
    fn prop_classify_mcp_payload_never_panics(input in mcp_fuzz_input_strategy()) {
        let res = classify_mcp_payload(&input);
        if let Ok(serde_json::Value::Array(_)) = serde_json::from_slice::<serde_json::Value>(&input) {
            prop_assert_eq!(res, Err(McpParseError::BatchUnsupported));
        }
    }

    #[test]
    fn prop_base64_json_bounds_and_never_panics(
        raw in proptest::collection::vec(any::<u8>(), 0..(24 * 1024)),
        from_bytes in any::<[u8; 20]>(),
        to_bytes in any::<[u8; 20]>(),
        value in any::<u64>(),
        valid_after in any::<u64>(),
        valid_before in any::<u64>(),
        nonce_bytes in any::<[u8; 32]>(),
    ) {
        let raw_str = String::from_utf8_lossy(&raw);
        let decode_res = decode_base64_json::<serde_json::Value>(&raw_str);
        if raw_str.len() > MAX_PAYMENT_HEADER_BYTES {
            let is_too_large = matches!(decode_res, Err(ProtocolError::PayloadTooLarge { .. }));
            prop_assert!(is_too_large, "expected PayloadTooLarge for len {}", raw_str.len());
        }

        let auth = Eip3009Authorization {
            from: format!("0x{}", hex::encode(from_bytes)),
            to: format!("0x{}", hex::encode(to_bytes)),
            value: MicroUsdc::new(value),
            valid_after,
            valid_before,
            nonce: format!("0x{}", hex::encode(nonce_bytes)),
        };
        let encoded = encode_base64_json(&auth).expect("auth payload always fits under 16 KiB");
        prop_assert!(encoded.len() <= MAX_PAYMENT_HEADER_BYTES);
        let decoded: Eip3009Authorization = decode_base64_json(&encoded).expect("round-trip decode");
        prop_assert_eq!(decoded, auth);
    }

    #[test]
    fn prop_verify_eip3009_rejects_random_and_high_s_without_panic(
        sig_str in random_sig_string_strategy(),
        (r_raw, s_seed, v_byte) in high_s_signature_strategy(),
    ) {
        let domain = sample_domain();
        let expected = sample_expected();
        let now = 1_700_000_000u64;
        let nonce = compute_nonce(
            domain.chain_id,
            expected.splitter,
            expected.provider,
            expected.fee_bps,
            expected.request_hash,
            expected.salt,
        );

        let _ = parse_signature_vrs(&sig_str);
        let proof = PaymentProof {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            network: expected.network.clone(),
            authorization: Eip3009Authorization {
                from: "0x90f79bf6eb2c4f870365e785982e1f101e93b906".to_owned(),
                to: format!("{:#x}", expected.splitter),
                value: expected.amount_micro_usdc,
                valid_after: now - 10,
                valid_before: now + 60,
                nonce: format!("{nonce:#x}"),
            },
            signature: sig_str,
        };
        // Arbitrary strings must never panic (and practically never recover the fixed signer).
        let _ = verify_receive_with_authorization(&domain, &expected, &proof, now);

        // Explicitly construct a high-s malleable scalar in (SECP256K1_N_HALF, SECP256K1_N).
        let span = SECP256K1_N - SECP256K1_N_HALF - U256::from(1);
        let s_offset = U256::from_be_bytes(s_seed) % span;
        let s_high = SECP256K1_N_HALF + U256::from(1) + s_offset;
        let mut r_fixed = r_raw;
        if U256::from_be_bytes(r_fixed).is_zero() {
            r_fixed[31] = 1;
        }
        let mut sig_bytes = [0u8; 65];
        sig_bytes[0..32].copy_from_slice(&r_fixed);
        sig_bytes[32..64].copy_from_slice(&s_high.to_be_bytes::<32>());
        sig_bytes[64] = v_byte;
        let high_s_hex = format!("0x{}", hex::encode(sig_bytes));

        prop_assert_eq!(
            parse_signature_vrs(&high_s_hex),
            Err(Eip3009Error::MalleableSignature)
        );
        let mut high_s_proof = proof;
        high_s_proof.signature = high_s_hex;
        prop_assert_eq!(
            verify_receive_with_authorization(&domain, &expected, &high_s_proof, now),
            Err(Eip3009Error::MalleableSignature)
        );
    }
}

#[test]
fn deterministic_mcp_deep_nesting_and_batch_smuggling() {
    let depth = 512usize;
    let mut nested = String::with_capacity(depth * 7 + 1);
    for _ in 0..depth {
        nested.push_str("{\"a\":");
    }
    nested.push('1');
    for _ in 0..depth {
        nested.push('}');
    }
    assert_eq!(
        classify_mcp_payload(nested.as_bytes()),
        Err(McpParseError::InvalidJson)
    );

    let smuggled = br#"[{"jsonrpc":"2.0","id":1,"method":"tools/list"},{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_forecast_pro"}}]"#;
    assert_eq!(
        classify_mcp_payload(smuggled),
        Err(McpParseError::BatchUnsupported)
    );
}
