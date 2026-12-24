import { serializeRuntimeOptions, toSafeJsLiteral } from '../serializeRuntimeOptions';

describe('toSafeJsLiteral', () => {
  it('matches JSON.stringify for ordinary values', () => {
    expect(toSafeJsLiteral('react')).toBe(String.raw`"react"`);
    expect(toSafeJsLiteral(42)).toBe('42');
    expect(toSafeJsLiteral(['a', 'b/c'])).toBe(String.raw`["a","b/c"]`);
    expect(toSafeJsLiteral({ name: 'host' })).toBe(String.raw`{"name":"host"}`);
  });

  it('embeds undefined as the bare keyword, matching template-literal interpolation of JSON.stringify(undefined)', () => {
    expect(toSafeJsLiteral(undefined)).toBe('undefined');
  });

  it(String.raw`escapes a literal "<" so a string value cannot form "</script>"`, () => {
    const escaped = toSafeJsLiteral('</script>');
    expect(escaped).not.toContain('<');
    expect(JSON.parse(escaped)).toBe('</script>');
  });

  it('escapes U+2028/U+2029 so the result stays a single valid string literal', () => {
    const value = 'line\u2028sep\u2029break';
    const escaped = toSafeJsLiteral(value);
    expect(escaped).not.toContain('\u2028');
    expect(escaped).not.toContain('\u2029');
    expect(new Function(`return ${escaped};`)()).toBe(value);
  });

  it('produces a value that evaluates back to the original when embedded in generated code', () => {
    const original = { pkg: '</script>', note: 'a\u2028b' };
    const roundTripped = new Function(`return ${toSafeJsLiteral(original)};`)();
    expect(roundTripped).toEqual(original);
  });
});

describe('generateRuntimePluginOption - safe JS literal', () => {
  it('should serialize complex megaObject', () => {
    const normalizeWhitespace = (value: string) => value.replace(/\s+/g, ' ').trim();
    const emptyArray: any[] = [];
    const emptyObject: any = {};

    const megaObject = {
      arrInsideObj: [{ x: 10 }, new Set(['s1', 's2'])],
      mapInsideObj: new Map([
        ['mapKey', new Set([12321])],
        ['mapSet', new Set([1, 2, 3])],
      ]),
      objInsideSet: new Set([{ a: 1 }, new Map([['mk', { nested: 'value' }]])]),
    };

    const input = {
      numberVal: 123,
      stringVal: 'hello world',
      booleanVal: true,
      nullVal: null,
      undefinedVal: undefined,
      symbolVal: Symbol('prod'),
      funcVal: function greet(name: string) {
        return 'hello ' + name;
      },
      dateVal: new Date('2023-10-10T10:00:00.000Z'),
      regexVal: /prod-test/gi,
      arrayVal: [1, 'a', true, [2, 3, [4, 5]]],
      nestedObj: { level1: { level2: { value: 'deep' } } },
      mapVal: new Map([['key1', 100]]),
      setVal: new Set([1, 'x', new Date('2020-01-01')]),
      emptyArray,
      emptyObject,
      megaObject,
    };

    console.time('bench-test');
    const code = serializeRuntimeOptions(input);
    console.timeEnd('bench-test');

    // Simple checks that key features exist
    expect(normalizeWhitespace(code)).toContain(
      normalizeWhitespace(`{"numberVal": 123, "stringVal": "hello world", "booleanVal": true, "nullVal": null, "undefinedVal": undefined, "symbolVal": Symbol("prod"), "funcVal": function greet(name) {
        return "hello " + name;
      }, "dateVal": new Date("2023-10-10T10:00:00.000Z"), "regexVal": new RegExp("prod-test", "gi"), "arrayVal": [1, "a", true, [2, 3, [4, 5]]], "nestedObj": {"level1": {"level2": {"value": "deep"}}}, "mapVal": new Map([["key1", 100]]), "setVal": new Set([1, "x", new Date("2020-01-01T00:00:00.000Z")]), "emptyArray": [], "emptyObject": {}, "megaObject": {"arrInsideObj": [{"x": 10}, new Set(["s1", "s2"])], "mapInsideObj": new Map([["mapKey", new Set([12321])], ["mapSet", new Set([1, 2, 3])]]), "objInsideSet": new Set([{"a": 1}, new Map([["mk", {"nested": "value"}]])])}}`)
    );
  });

  it.each([
    ['serializeRuntimeOptions', serializeRuntimeOptions],
    ['toSafeJsLiteral', toSafeJsLiteral],
  ] as const)('preserves own __proto__ properties with %s', (_name, serialize) => {
    const input = JSON.parse('{"__proto__":{"flag":true},"items":[{"x":1,"__proto__":null}]}');
    const result = new Function(`return (${serialize(input)});`)();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(result.__proto__).toEqual({ flag: true });
    expect(result.flag).toBeUndefined();
    expect(Object.getPrototypeOf(result.items[0])).toBe(Object.prototype);
    expect(Object.hasOwn(result.items[0], '__proto__')).toBe(true);
    expect(result.items[0].__proto__).toBeNull();
  });

  it('leaves text resembling a __proto__ property unchanged', () => {
    const input = { text: '{"__proto__":"value"}' };
    expect(toSafeJsLiteral(input)).toBe(JSON.stringify(input));
    expect(new Function(`return (${serializeRuntimeOptions(input)});`)()).toEqual(input);
  });

  it('serializes repeated references without treating them as circular', () => {
    const shared = { nested: { value: 1 } };

    expect(serializeRuntimeOptions({ first: shared, second: shared })).toBe(
      '{"first": {"nested": {"value": 1}}, "second": {"nested": {"value": 1}}}'
    );
  });

  it('still marks references that are circular in the active path', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(serializeRuntimeOptions({ circular })).toBe('{"circular": {"self": "__circular__"}}');
  });

  it('serializes method-shorthand functions as evaluable object-literal values', () => {
    const code = serializeRuntimeOptions({
      onError() {
        return 1;
      },
    });
    expect(code).toMatch(/"onError":\s*function\s*\(/);
    const evaluated = new Function(`return (${code});`)() as { onError: () => number };
    expect(evaluated.onError()).toBe(1);
  });

  it('does not emit native-function source that cannot be parsed', () => {
    const code = serializeRuntimeOptions({ parse: JSON.parse });
    // Native functions stringify as `function parse() { [native code] }`, which
    // is not valid JS. Skip them with `undefined` so the object literal loads.
    expect(code).toBe('{"parse": undefined}');
    expect(() => new Function(`return (${code});`)()).not.toThrow();
    expect(new Function(`return (${code});`)().parse).toBeUndefined();
  });

  it('serializes reserved-word method names without emitting invalid function names', () => {
    const code = serializeRuntimeOptions({
      default() {
        return 1;
      },
    });
    const evaluated = new Function(`return (${code});`)() as { default: () => number };
    expect(evaluated.default()).toBe(1);
  });

  it.each(['async', 'class', 'function', "'on-error'", '"quoted"', 'get ', 'set ', '42'])(
    'preserves a method written as %s()',
    (name) => {
      // Preserve the original spelling, including whitespace, through transpilation.
      const holder = new Function(`return ({ ${name}() { return 7 } });`)();
      const code = serializeRuntimeOptions({ method: Object.values(holder)[0] });
      expect(new Function(`return (${code});`)().method()).toBe(7);
    }
  );

  it('retains async and generator behavior for quoted method names', async () => {
    const options = {
      async 'on-error'() {
        return 1;
      },
      *'next-item'() {
        yield 2;
      },
      async *'next-async'() {
        yield 3;
      },
    };
    const result = new Function(`return (${serializeRuntimeOptions(options)});`)();
    await expect(result['on-error']()).resolves.toBe(1);
    expect(result['next-item']().next().value).toBe(2);
    expect((await result['next-async']().next()).value).toBe(3);
  });

  it('still skips getter and setter functions', () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      {
        get value() {
          return 1;
        },
        set value(_value: number) {},
      },
      'value'
    )!;
    const code = serializeRuntimeOptions({ read: descriptor.get, write: descriptor.set });
    expect(code).toBe('{"read": undefined, "write": undefined}');
  });

  it('skips computed method names instead of emitting invalid JavaScript', () => {
    const hook = 'onError';
    const options = {
      [hook]() {
        return 1;
      },
    };
    const code = serializeRuntimeOptions(options);
    expect(code).toBe('{"onError": undefined}');
    expect(() => new Function(`return (${code});`)()).not.toThrow();
  });
});

describe('serializeRuntimeOptions - edge values', () => {
  const rebuild = (value: unknown) =>
    new Function(`return (${serializeRuntimeOptions({ value })});`)().value;

  it('serializes an invalid Date instead of throwing', () => {
    const date = rebuild(new Date(Number.NaN));
    expect(date).toBeInstanceOf(Date);
    expect(date.getTime()).toBeNaN();
  });

  it('keeps -0', () => {
    expect(rebuild(-0)).toBe(-0);
  });

  it('keeps a symbol without a description distinct from Symbol("")', () => {
    expect(rebuild(Symbol()).description).toBeUndefined();
    expect(rebuild(Symbol('')).description).toBe('');
  });
});
