import {
  answerKeyFor,
  correctIndexFor,
  formIdFromEditUrl,
  isGoogleFormUrl,
  parseGoogleFormQuestions,
} from './school-quiz-bank.policy';

const page = (items: unknown[]) =>
  `<html><script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify([null, [null, items]])};</script></html>`;
const choice = (id: number, prompt: string, options: string[]) => [
  id,
  prompt,
  null,
  2,
  [[id + 1, options.map((o) => [o, null, null, null, 0])]],
];

describe('reading an item bank out of its Google Form', () => {
  it('keeps the choice questions and drops the name box and the section header', () => {
    const html = page([
      [1, 'Your full name', null, 0, [[2, null, 1]]],
      [3, 'Questions', null, 8],
      choice(10, ' 1. Which is a well-defined set? ', [
        'Tall students',
        'Naturals below 5',
      ]),
      choice(20, '2. 2 + 2 =', ['3', '4', '', '5']),
    ]);
    expect(parseGoogleFormQuestions(html)).toEqual([
      {
        prompt: '1. Which is a well-defined set?',
        options: ['Tall students', 'Naturals below 5'],
        sourceItemId: '10',
      },
      { prompt: '2. 2 + 2 =', options: ['3', '4', '5'], sourceItemId: '20' },
    ]);
  });

  it('reads nothing from a page that is not a form', () => {
    expect(parseGoogleFormQuestions('<html>Sign in</html>')).toEqual([]);
    expect(
      parseGoogleFormQuestions(
        '<script>FB_PUBLIC_LOAD_DATA_ = {oops;</script>',
      ),
    ).toEqual([]);
  });

  it('fetches Google Forms only', () => {
    expect(
      isGoogleFormUrl(
        'https://docs.google.com/forms/d/e/1FAIpQLSdS62rplQz0rReakBkg/viewform',
      ),
    ).toBe(true);
    expect(isGoogleFormUrl('https://forms.gle/abc123')).toBe(true);
    expect(isGoogleFormUrl('http://169.254.169.254/latest/meta-data')).toBe(
      false,
    );
    expect(isGoogleFormUrl('https://docs.google.com.evil.test/forms/x')).toBe(
      false,
    );
  });
});

describe('matching an answer key', () => {
  const resource = {
    studentUrl:
      'https://docs.google.com/forms/d/e/1FAIpQLSdS62rplQz0rReakBkgAAAA/viewform?usp=sf_link',
    teacherUrl:
      'https://docs.google.com/forms/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit',
  };
  const key = {
    formId: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345',
    items: [
      {
        itemId: 10,
        title: 'renamed since',
        choices: [
          { value: 'Tall students' },
          { value: ' naturals BELOW 5 ', isCorrect: true },
        ],
      },
      {
        itemId: 99,
        title: '2. 2 + 2 =',
        choices: [
          { value: '3', isCorrect: true },
          { value: '4', isCorrect: true },
        ],
      },
    ],
  };

  it('finds the form by its edit id or its published id', () => {
    expect(formIdFromEditUrl(resource.teacherUrl)).toBe(
      '1AbCdEfGhIjKlMnOpQrStUvWxYz012345',
    );
    expect(formIdFromEditUrl(resource.studentUrl)).toBe('');
    expect(answerKeyFor(resource, [{ formId: 'other' }, key])).toBe(key);
    const byPublished = {
      publishedUrl:
        'https://docs.google.com/forms/d/e/1FAIpQLSdS62rplQz0rReakBkgAAAA/viewform',
    };
    expect(
      answerKeyFor({ studentUrl: resource.studentUrl, teacherUrl: null }, [
        byPublished,
      ]),
    ).toBe(byPublished);
    expect(answerKeyFor(resource, [{ formId: 'other' }])).toBeNull();
  });

  it('finds the answer by the item id, then by wording, and by the option’s wording', () => {
    expect(
      correctIndexFor(
        {
          prompt: '1. Which?',
          options: ['Tall students', 'Naturals below 5'],
          sourceItemId: '10',
        },
        key,
      ),
    ).toBe(1);
    expect(
      correctIndexFor(
        {
          prompt: '1. Which?',
          options: ['Tall students', 'Naturals below 5'],
          sourceItemId: null,
        },
        key,
      ),
    ).toBeNull();
  });

  it('leaves a question unanswered when the key does not settle it', () => {
    // Two options marked correct.
    expect(
      correctIndexFor(
        { prompt: '2. 2 + 2 =', options: ['3', '4'], sourceItemId: null },
        key,
      ),
    ).toBeNull();
    // The correct option is not one the bank holds.
    expect(
      correctIndexFor(
        { prompt: 'x', options: ['A', 'B'], sourceItemId: '10' },
        key,
      ),
    ).toBeNull();
  });
});
