const { addDuration, calculateAge, gymDate, parseLocalDate } = require('../dist/common/local-date');

describe('gym calendar dates', () => {
  test('calendar months clamp the end of shorter months', () => {
    expect(addDuration('2024-01-31', 1, 'months')).toBe('2024-02-29');
    expect(addDuration('2023-01-31', 1, 'months')).toBe('2023-02-28');
    expect(addDuration('2024-02-29', 1, 'years')).toBe('2025-02-28');
  });

  test('date-only parsing rejects invalid and out-of-range days', () => {
    expect(() => parseLocalDate('2024-02-30')).toThrow('valid date');
    expect(() => parseLocalDate('2024-2-03')).toThrow('valid date');
    expect(() => parseLocalDate('1850-02-03')).toThrow('valid date');
  });

  test('the gym time zone controls the local day', () => {
    const instant = new Date('2026-03-01T21:00:00.000Z');
    expect(gymDate('Asia/Colombo', instant)).toBe('2026-03-02');
    expect(gymDate('UTC', instant)).toBe('2026-03-01');
  });

  test('age categories can transition on a birthday', () => {
    expect(calculateAge('2000-06-14', '2026-06-13')).toBe(25);
    expect(calculateAge('2000-06-14', '2026-06-14')).toBe(26);
    expect(() => calculateAge('2026-06-15', '2026-06-14')).toThrow('Date of birth');
  });
});
