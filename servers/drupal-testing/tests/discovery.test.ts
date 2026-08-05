import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverTests } from '../src/runtime/discovery.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('test discovery', () => {
  it('discovers PHPUnit and JavaScript tests while excluding contrib by default', async () => {
    const root = await mkdtemp(join(tmpdir(), 'drupal-testing-discovery-'));
    roots.push(root);

    const customDir = join(root, 'web/modules/custom/example/tests/src/Kernel');
    const jsDir = join(root, 'web/modules/custom/example/js');
    const contribDir = join(root, 'web/modules/contrib/vendor/tests/src/Unit');
    await Promise.all([
      mkdir(customDir, { recursive: true }),
      mkdir(jsDir, { recursive: true }),
      mkdir(contribDir, { recursive: true }),
    ]);

    await writeFile(
      join(customDir, 'ExampleTest.php'),
      [
        '<?php',
        'namespace Drupal\\Tests\\example\\Kernel;',
        'use Drupal\\KernelTests\\KernelTestBase;',
        '/** @group example */',
        'final class ExampleTest extends KernelTestBase {',
        '  public function testWidget(): void {}',
        '}',
        '',
      ].join('\n'),
    );
    await writeFile(
      join(jsDir, 'widget.test.ts'),
      "describe('widget', () => { it('works', () => {}); });\n",
    );
    await writeFile(
      join(contribDir, 'VendorTest.php'),
      [
        '<?php',
        'final class VendorTest extends UnitTestCase {',
        '  public function testVendor(): void {}',
        '}',
        '',
      ].join('\n'),
    );

    const result = await discoverTests(root, {
      include_contrib: false,
      limit: 100,
    });

    expect(result.tests).toHaveLength(2);
    expect(result.tests.map((test) => test.level).sort()).toEqual(['javascript', 'kernel']);
    expect(result.tests.every((test) => test.module === 'example')).toBe(true);
    expect(result.tests.find((test) => test.level === 'kernel')?.methods).toEqual(['testWidget']);
  });
});
