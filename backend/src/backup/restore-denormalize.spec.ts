// أداة الاستعادة — denormalize: نوع العمود أولًا (دلتا صغيرة 4).
// قيمة jsonb مشروعة بشكل {"__bytea_b64": "..."} لا تتحول Buffer.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { denormalize } = require('../../tools/restore-backup.js') as {
  denormalize: (value: unknown, column: { type: string }) => unknown;
};

describe('restore denormalize — column type wins', () => {
  it('jsonb/json values keep the __bytea_b64 shape as JSON', () => {
    const v = { __bytea_b64: 'aGk=' };
    expect(denormalize(v, { type: 'jsonb' })).toBe('{"__bytea_b64":"aGk="}');
    expect(denormalize(v, { type: 'json' })).toBe('{"__bytea_b64":"aGk="}');
    expect(denormalize([{ __bytea_b64: 'aGk=' }], { type: 'jsonb' })).toBe(
      '[{"__bytea_b64":"aGk="}]',
    );
  });
  it('bytea columns decode, including empty bytea', () => {
    expect(
      (
        denormalize({ __bytea_b64: 'aGk=' }, { type: 'bytea' }) as Buffer
      ).toString(),
    ).toBe('hi');
    expect(denormalize({ __bytea_b64: '' }, { type: 'bytea' })).toHaveLength(0);
  });
  it('bytea arrays decode element-wise; other types pass through', () => {
    const arr = denormalize([{ __bytea_b64: 'aGk=' }, null], {
      type: 'bytea[]',
    }) as unknown[];
    expect((arr[0] as Buffer).toString()).toBe('hi');
    expect(arr[1]).toBeNull();
    expect(denormalize('نص', { type: 'text' })).toBe('نص');
    expect(denormalize(null, { type: 'bytea' })).toBeNull();
  });
});
