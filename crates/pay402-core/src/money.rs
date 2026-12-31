use std::fmt;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Number of micro-USDC units in 1 USDC (`1 USDC = 1_000_000`).
pub const MICRO_USDC_PER_USDC: u64 = 1_000_000;

/// Maximum allowed platform fee in basis points (500 bps = 5.00%).
pub const MAX_FEE_BPS: u16 = 500;

/// Basis-points denominator (`10_000 bps = 100.00%`).
const BPS_DENOMINATOR: u128 = 10_000;

/// Integer-only monetary value denominated in micro-USDC (`1 USDC = 1_000_000`).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize,
)]
#[serde(transparent)]
pub struct MicroUsdc(u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum MoneyError {
    #[error("micro-USDC arithmetic overflow")]
    Overflow,
    #[error("micro-USDC arithmetic underflow")]
    Underflow,
    #[error("fee_bps {fee_bps} exceeds maximum allowed {max_fee_bps}")]
    FeeBpsOutOfRange { fee_bps: u16, max_fee_bps: u16 },
}

impl MicroUsdc {
    pub const ZERO: Self = Self(0);

    pub const fn new(amount: u64) -> Self {
        Self(amount)
    }

    pub const fn as_u64(self) -> u64 {
        self.0
    }

    pub fn checked_add(self, rhs: Self) -> Result<Self, MoneyError> {
        self.0
            .checked_add(rhs.0)
            .map(Self)
            .ok_or(MoneyError::Overflow)
    }

    pub fn checked_sub(self, rhs: Self) -> Result<Self, MoneyError> {
        self.0
            .checked_sub(rhs.0)
            .map(Self)
            .ok_or(MoneyError::Underflow)
    }

    /// Splits `self` into `(provider_amount, platform_fee)` using `u128` arithmetic.
    ///
    /// Guarantees:
    /// - `fee_bps <= MAX_FEE_BPS`
    /// - `platform_fee = (amount * fee_bps) / 10_000`
    /// - `provider_amount = amount - platform_fee`
    /// - `provider_amount + platform_fee == self` (zero dust loss)
    pub fn split_fee(self, fee_bps: u16) -> Result<(Self, Self), MoneyError> {
        if fee_bps > MAX_FEE_BPS {
            return Err(MoneyError::FeeBpsOutOfRange {
                fee_bps,
                max_fee_bps: MAX_FEE_BPS,
            });
        }

        let amount_u128 = u128::from(self.0);
        let fee_u128 = (amount_u128 * u128::from(fee_bps)) / BPS_DENOMINATOR;
        let fee = u64::try_from(fee_u128).map_err(|_| MoneyError::Overflow)?;
        let provider = self.0.checked_sub(fee).ok_or(MoneyError::Underflow)?;

        Ok((Self(provider), Self(fee)))
    }

    /// Formats the amount as a USD string using integer division/modulo only.
    pub fn to_usd_string(self) -> String {
        let dollars = self.0 / MICRO_USDC_PER_USDC;
        let micros = self.0 % MICRO_USDC_PER_USDC;
        format!("${dollars}.{micros:06}")
    }
}

impl fmt::Display for MicroUsdc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_usd_string())
    }
}

impl From<u64> for MicroUsdc {
    fn from(value: u64) -> Self {
        Self(value)
    }
}

impl From<MicroUsdc> for u64 {
    fn from(value: MicroUsdc) -> Self {
        value.0
    }
}

impl TryFrom<i64> for MicroUsdc {
    type Error = MoneyError;

    fn try_from(value: i64) -> Result<Self, Self::Error> {
        u64::try_from(value)
            .map(Self)
            .map_err(|_| MoneyError::Underflow)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_fee_zero_bps() {
        let amount = MicroUsdc::new(1_000_000);
        let (provider, fee) = amount.split_fee(0).expect("split should succeed");
        assert_eq!(provider, MicroUsdc::new(1_000_000));
        assert_eq!(fee, MicroUsdc::ZERO);
        assert_eq!(provider.checked_add(fee).unwrap(), amount);
    }

    #[test]
    fn split_fee_150_bps() {
        let amount = MicroUsdc::new(1_000_000);
        let (provider, fee) = amount.split_fee(150).expect("split should succeed");
        assert_eq!(fee, MicroUsdc::new(15_000));
        assert_eq!(provider, MicroUsdc::new(985_000));
        assert_eq!(provider.checked_add(fee).unwrap(), amount);
    }

    #[test]
    fn split_fee_500_bps() {
        let amount = MicroUsdc::new(1_000_000);
        let (provider, fee) = amount.split_fee(500).expect("split should succeed");
        assert_eq!(fee, MicroUsdc::new(50_000));
        assert_eq!(provider, MicroUsdc::new(950_000));
        assert_eq!(provider.checked_add(fee).unwrap(), amount);
    }

    #[test]
    fn split_fee_501_bps_rejected() {
        let amount = MicroUsdc::new(1_000_000);
        let err = amount.split_fee(501).unwrap_err();
        assert_eq!(
            err,
            MoneyError::FeeBpsOutOfRange {
                fee_bps: 501,
                max_fee_bps: MAX_FEE_BPS,
            }
        );
    }

    #[test]
    fn split_fee_one_micro_usdc_no_dust_loss() {
        let amount = MicroUsdc::new(1);
        for bps in [0u16, 150, 500] {
            let (provider, fee) = amount.split_fee(bps).expect("split should succeed");
            assert_eq!(provider, MicroUsdc::new(1));
            assert_eq!(fee, MicroUsdc::ZERO);
            assert_eq!(provider.checked_add(fee).unwrap(), amount);
        }
    }

    #[test]
    fn split_fee_zero_amount() {
        let (provider, fee) = MicroUsdc::ZERO
            .split_fee(500)
            .expect("split should succeed");
        assert_eq!(provider, MicroUsdc::ZERO);
        assert_eq!(fee, MicroUsdc::ZERO);
    }

    #[test]
    fn split_fee_u64_max_no_overflow() {
        let max = MicroUsdc::new(u64::MAX);
        for bps in [0u16, 150, 500] {
            let (provider, fee) = max.split_fee(bps).expect("split must not overflow");
            let expected_fee = u64::try_from((u128::from(u64::MAX) * u128::from(bps)) / 10_000)
                .expect("fee fits in u64");
            assert_eq!(fee, MicroUsdc::new(expected_fee));
            assert_eq!(provider, MicroUsdc::new(u64::MAX - expected_fee));
            assert_eq!(provider.checked_add(fee).unwrap(), max);
        }
    }

    #[test]
    fn checked_arithmetic_bounds() {
        assert_eq!(
            MicroUsdc::new(u64::MAX).checked_add(MicroUsdc::new(1)),
            Err(MoneyError::Overflow)
        );
        assert_eq!(
            MicroUsdc::ZERO.checked_sub(MicroUsdc::new(1)),
            Err(MoneyError::Underflow)
        );
        assert_eq!(
            MicroUsdc::new(500).checked_sub(MicroUsdc::new(200)),
            Ok(MicroUsdc::new(300))
        );
    }

    #[test]
    fn try_from_i64_rejects_negative() {
        assert_eq!(MicroUsdc::try_from(-1i64), Err(MoneyError::Underflow));
        assert_eq!(MicroUsdc::try_from(0i64), Ok(MicroUsdc::ZERO));
        assert_eq!(
            MicroUsdc::try_from(1_234_567i64),
            Ok(MicroUsdc::new(1_234_567))
        );
    }

    #[test]
    fn display_usd_formatting() {
        assert_eq!(MicroUsdc::ZERO.to_string(), "$0.000000");
        assert_eq!(MicroUsdc::new(1).to_string(), "$0.000001");
        assert_eq!(MicroUsdc::new(1_500_000).to_string(), "$1.500000");
        assert_eq!(MicroUsdc::new(12_000_042).to_string(), "$12.000042");
    }

    #[test]
    fn serde_round_trip_as_integer() {
        let amount = MicroUsdc::new(250_000);
        let json = serde_json::to_string(&amount).expect("serialize");
        assert_eq!(json, "250000");
        let parsed: MicroUsdc = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(parsed, amount);
    }
}
