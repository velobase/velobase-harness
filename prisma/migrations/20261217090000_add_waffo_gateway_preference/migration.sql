-- Add Waffo Pancake as an optional merchant-of-record payment gateway preference.
ALTER TYPE "UserPaymentGatewayPreference" ADD VALUE IF NOT EXISTS 'WAFFO';
