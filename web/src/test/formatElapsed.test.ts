import { formatElapsed } from '../utils/formatElapsed'

test('formats seconds, minutes and hours', () => {
  expect(formatElapsed(0)).toBe('0s')
  expect(formatElapsed(9_000)).toBe('9s')
  expect(formatElapsed(65_000)).toBe('1m 5s')
  expect(formatElapsed(3_725_000)).toBe('1h 2m')
})

test('clamps negative clock skew to zero', () => {
  expect(formatElapsed(-500)).toBe('0s')
})
