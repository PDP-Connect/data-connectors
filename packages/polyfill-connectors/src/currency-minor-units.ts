// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** ISO 4217 currencies with other than two decimal places (2026-09-17).
 * HUF and PKR have two in the standard, even when Intl gives zero.
 */
const CURRENCY_DECIMALS: Readonly<Record<string, number>> = {
	BHD: 3,
	BIF: 0,
	CLF: 4,
	CLP: 0,
	DJF: 0,
	GNF: 0,
	IQD: 3,
	ISK: 0,
	JOD: 3,
	JPY: 0,
	KMF: 0,
	KRW: 0,
	KWD: 3,
	LYD: 3,
	OMR: 3,
	PYG: 0,
	RWF: 0,
	TND: 3,
	UGX: 0,
	UYI: 0,
	UYW: 4,
	VND: 0,
	VUV: 0,
	XAF: 0,
	XOF: 0,
	XPF: 0,
};

export function currencyMinorDigits(currency: unknown): number {
	const code = typeof currency === "string" ? currency.toUpperCase() : "";
	return Object.hasOwn(CURRENCY_DECIMALS, code)
		? (CURRENCY_DECIMALS[code] ?? 2)
		: 2;
}

export function currencyMinorUnits(amount: number, currency: unknown): number {
	return Math.round(amount * 10 ** currencyMinorDigits(currency));
}
