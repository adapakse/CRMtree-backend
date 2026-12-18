'use strict';

const { splitPhoneNumbers } = require('../utils/phoneList');

describe('splitPhoneNumbers', () => {
  test.each([
    ['+48583461700, +48587511100', ['+48583461700', '+48587511100']],
    ['22 111 22 33; 22 111 22 44', ['22 111 22 33', '22 111 22 44']],
    ['602 350 630\n+48 22 123 45 67', ['602 350 630', '+48 22 123 45 67']],
    ['+48 602 350 630, 602350630', ['+48 602 350 630', '602350630']],
    ['+48583461700, +48583461700', ['+48583461700']],
    [' +48583461700 ,, +48587511100 ', ['+48583461700', '+48587511100']],
  ])('dzieli "%s"', (value, expected) => {
    expect(splitPhoneNumbers(value)).toEqual(expected);
  });

  test.each([
    ['+48 58 346 17 00', ['+48 58 346 17 00']],
    ['58 346 17 00, wew. 12', ['58 346 17 00, wew. 12']],
    ['(22) 123-45-67', ['(22) 123-45-67']],
  ])('nie dzieli "%s"', (value, expected) => {
    expect(splitPhoneNumbers(value)).toEqual(expected);
  });

  test.each([[null], [undefined], [''], ['   ']])('pusta wartość %p → []', value => {
    expect(splitPhoneNumbers(value)).toEqual([]);
  });
});
