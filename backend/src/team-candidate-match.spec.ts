// حدود بحث إضافة الموظف (أحمد 2026-12-10 11:23): الاسم ≥70٪
// تشابه بعد تطبيع عربي، والموبايل 100٪ (يُفرض في الخدمة ويُغطى
// e2e). هنا حدود النسبة نفسها بالأرقام.
import {
  normalizeArabicName,
  teamNameSimilarity,
  teamNameMatches,
  TEAM_NAME_SIMILARITY_THRESHOLD,
} from './team-candidate-match';

describe('teamNameSimilarity — عتبة 70٪', () => {
  const registered = 'محمد أحمد علي حسن';

  it('المطابق تمامًا = 100٪ ويعدّي', () => {
    expect(teamNameSimilarity(registered, registered)).toBe(1);
    expect(teamNameMatches(registered, registered)).toBe(true);
  });

  it('اختلافات الهمزة/الألف/التاء المربوطة/المسافات تتطبّع لـ 100٪', () => {
    expect(normalizeArabicName('  فاطمة   إبراهيم آدم  ')).toBe(
      'فاطمه ابراهيم ادم',
    );
    expect(teamNameSimilarity('محمد احمد علي حسن', registered)).toBe(1);
    expect(
      teamNameMatches('فاطمه الزهراء محمد علي', 'فاطمة الزهراء محمد على'),
    ).toBe(true);
  });

  it('اسم قريب مش بالظبط وفوق 70٪ يعدّي', () => {
    // حرف ناقص من اسم طويل
    const sim = teamNameSimilarity('محمد أحمد علي حس', registered);
    expect(sim).toBeGreaterThanOrEqual(TEAM_NAME_SIMILARITY_THRESHOLD);
    expect(teamNameMatches('محمد أحمد علي حس', registered)).toBe(true);
    // الاسم الثلاثي من الرباعي (ناقص اللقب) فوق العتبة
    expect(teamNameMatches('محمد أحمد علي', registered)).toBe(true);
  });

  it('اسم تحت 70٪ ما يعدّيش', () => {
    expect(teamNameSimilarity('محمد أحمد', registered)).toBeLessThan(0.7);
    expect(teamNameMatches('محمد أحمد', registered)).toBe(false);
    expect(teamNameMatches('خالد سمير محمود رضوان', registered)).toBe(false);
    expect(teamNameMatches('', registered)).toBe(false);
    expect(teamNameMatches(registered, '')).toBe(false);
  });

  it('الحد بالظبط: 70٪ تعدّي وأقل منها لا', () => {
    // 10 حروف، 3 مختلفة = 0.70 بالظبط
    expect(teamNameSimilarity('abcdefghij', 'abcXYZghij')).toBeCloseTo(0.7, 10);
    expect(teamNameMatches('abcdefghij', 'abcXYZghij')).toBe(true);
    // 4 مختلفة = 0.60
    expect(teamNameMatches('abcdefghij', 'abWXYZghij')).toBe(false);
  });
});
