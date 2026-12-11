Card title: Add a formatPrice helper for the invoice page

Description: The invoice page prints raw cents (e.g. 1999). Add a small helper that turns an integer number of cents into a dollar string, and use it on the invoice total.

Locked acceptance criteria:
- c1: formatPrice(cents) returns a dollar string with two decimals, e.g. 1999 becomes "$19.99".
- c2: formatPrice rejects a value that is not a whole number by throwing an error.
- c3: The invoice total line uses formatPrice instead of printing raw cents.
- c4: A unit test covers a normal amount, zero, and a non-integer input.
