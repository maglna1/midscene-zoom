import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  cropByCenter,
  preProcessImageUrl,
  scaleImage,
} from '../../src/img/transform';

describe('preapareImageUrl', () => {
  it('url is not a string will throw an error', async () => {
    await expect(preProcessImageUrl(1 as any, false)).rejects.toThrowError(
      'url must be a string, but got 1 with type number',
    );
    await expect(preProcessImageUrl({} as any, false)).rejects.toThrowError(
      'url must be a string, but got [object Object] with type object',
    );
    await expect(preProcessImageUrl(null as any, false)).rejects.toThrow(
      'url must be a string, but got null with type object',
    );
    await expect(preProcessImageUrl(undefined as any, false)).rejects.toThrow(
      'url must be a string, but got undefined with type undefined',
    );
  });

  it('base64 string will not be converted', async () => {
    expect(await preProcessImageUrl('data:image/png;base64,aaa', false)).toBe(
      'data:image/png;base64,aaa',
    );
  });

  it('base64 string will be normalized for url-safe model payloads', async () => {
    expect(
      await preProcessImageUrl('data:image/png;base64,aaa\r\nbbb ccc', false),
    ).toBe('data:image/png;base64,aaabbbccc');
  });

  it('local file path will be converted to base64', async () => {
    expect(
      await preProcessImageUrl(
        path.resolve(__dirname, '../fixtures/2x2.jpeg'),
        false,
      ),
    ).toMatchInlineSnapshot(
      `"data:image/jpeg;base64,/9j/4AAQSkZJRgABAgEASABIAAD/4QDKRXhpZgAATU0AKgAAAAgABgESAAMAAAABAAEAAAEaAAUAAAABAAAAVgEbAAUAAAABAAAAXgEoAAMAAAABAAIAAAITAAMAAAABAAEAAIdpAAQAAAABAAAAZgAAAAAAAABIAAAAAQAAAEgAAAABAAeQAAAHAAAABDAyMjGRAQAHAAAABAECAwCgAAAHAAAABDAxMDCgAQADAAAAAQABAACgAgAEAAAAAQAAAAKgAwAEAAAAAQAAAAKkBgADAAAAAQAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwABAQEBAQECAQECAwICAgMEAwMDAwQFBAQEBAQFBgUFBQUFBQYGBgYGBgYGBwcHBwcHCAgICAgJCQkJCQkJCQkJ/9sAQwEBAQECAgIEAgIECQYFBgkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJ/90ABAAB/9oADAMBAAIRAxEAPwD+/iiiigD/2Q=="`,
    );
  });

  it('http url will not be converted to base64 by default', async () => {
    expect(
      await preProcessImageUrl(
        'https://github.githubassets.com/favicons/favicon.svg',
        false,
      ),
    ).toBe('https://github.githubassets.com/favicons/favicon.svg');
  });

  it('http url will be converted to base64 if convertHttpImage2Base64 is true', async () => {
    const mockData = Buffer.from('image-data');
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(mockData, {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      }),
    );

    const base64 = await preProcessImageUrl(
      'https://github.githubassets.com/favicons/favicon.svg',
      true,
    );

    expect(base64).toBe(
      `data:image/svg+xml;base64,${mockData.toString('base64')}`,
    );
    fetchSpy.mockRestore();
  });
});

describe('scaleImage', () => {
  // 1x1 white pixel JPEG image in base64
  const onePixelWhiteImage =
    'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMDAwMDAwMDAwMEBAQEBAYFBQUFBgkGBwYHBgkOCAoICAoIDgwPDAsMDwwWEQ8PERYZFRQVGR4bGx4mJCYyMkMBAwMDAwMDAwMDAwQEBAQEBgUFBQUGCQYHBgcGCQ4ICggICggODA8MCwwPDBYRDw8RFhkVFBUZHhsbHiYkJjIyQ//CABEIAAEAAQMBIgACEQEDEQH/xAAnAAEBAAAAAAAAAAAAAAAAAAAACQEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEAMQAAAAqmD/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/AH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AH//2Q==';

  it('should scale up image by 2x and verify dimensions', async () => {
    const result = await scaleImage(onePixelWhiteImage, 2);

    expect(result.width).toBe(2);
    expect(result.height).toBe(2);
    expect(result.imageBase64).toMatchInlineSnapshot(
      `"data:image/jpeg;base64,/9j/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpgA//Z"`,
    );
  });

  it('should scale up image by 3x and verify dimensions', async () => {
    const result = await scaleImage(onePixelWhiteImage, 3);

    expect(result.width).toBe(3);
    expect(result.height).toBe(3);
    expect(result.imageBase64).toMatchInlineSnapshot(
      `"data:image/jpeg;base64,/9j/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAADAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpgA//Z"`,
    );
  });

  it('should throw error for negative scale factor', async () => {
    await expect(scaleImage(onePixelWhiteImage, -1)).rejects.toThrow(
      'Scale factor must be positive',
    );
  });

  it('should throw error for zero scale factor', async () => {
    await expect(scaleImage(onePixelWhiteImage, 0)).rejects.toThrow(
      'Scale factor must be positive',
    );
  });

  it('should fall back to Photon when Sharp fails', async () => {
    // Mock getSharp to throw an error
    const getSharpModule = await import('../../src/img/get-sharp');
    const originalGetSharp = getSharpModule.default;

    vi.spyOn(getSharpModule, 'default').mockRejectedValue(
      new Error('Sharp not available'),
    );

    const result = await scaleImage(onePixelWhiteImage, 2);

    expect(result.width).toBe(2);
    expect(result.height).toBe(2);
    expect(result.imageBase64).toMatchInlineSnapshot(
      `"data:image/jpeg;base64,/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAACAAIDAREAAhEBAxEB/9sAQwADAgIDAgIDAwMDBAMDBAUIBQUEBAUKBwcGCAwKDAwLCgsLDQ4SEA0OEQ4LCxAWEBETFBUVFQwPFxgWFBgSFBUU/9sAQwEDBAQFBAUJBQUJFA0LDRQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD9U6AP/9k="`,
    );

    // Restore original implementation
    vi.spyOn(getSharpModule, 'default').mockResolvedValue(
      await originalGetSharp(),
    );
  });

  it('should fall back to Photon when Sharp throws during processing', async () => {
    // Mock getSharp to return a mock Sharp that throws during processing
    const getSharpModule = await import('../../src/img/get-sharp');
    const mockSharp = vi.fn(() => {
      throw new Error('Sharp processing failed');
    });

    vi.spyOn(getSharpModule, 'default').mockResolvedValue(mockSharp as any);

    const result = await scaleImage(onePixelWhiteImage, 3);

    expect(result.width).toBe(3);
    expect(result.height).toBe(3);
    expect(result.imageBase64).toMatchInlineSnapshot(
      `"data:image/jpeg;base64,/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAADAAMDAREAAhEBAxEB/9sAQwADAgIDAgIDAwMDBAMDBAUIBQUEBAUKBwcGCAwKDAwLCgsLDQ4SEA0OEQ4LCxAWEBETFBUVFQwPFxgWFBgSFBUU/9sAQwEDBAQFBAUJBQUJFA0LDRQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD9U6AP/9k="`,
    );

    // Restore
    vi.restoreAllMocks();
  });
});

// 用 2x2.jpeg 缩放出来的 200x200 图,方便用 center 坐标反推期望 rect。
async function make200x200Base64() {
  const original = await preProcessImageUrl(
    path.resolve(__dirname, '../fixtures/2x2.jpeg'),
    false,
  );
  const { imageBase64 } = await scaleImage(original, 100);
  return imageBase64;
}

describe('cropByCenter', () => {
  it('center inside image, no clamp', async () => {
    const base64 = await make200x200Base64();
    const result = await cropByCenter(base64, { x: 100, y: 100 }, 50);
    // center=100, half=25 → left=75, top=75, w=h=50
    expect(result.rect).toEqual({ left: 75, top: 75, width: 50, height: 50 });
    expect(result.width).toBe(50);
    expect(result.height).toBe(50);
  });

  it('center near left/top edges clamps origin to 0, keeps full size', async () => {
    const base64 = await make200x200Base64();
    // center=10, half=25 → left=top=-15 → 夹到 0;left+width=50 ≤ 200,
    // width/height 不动 → 50x50 落在左上角。
    const result = await cropByCenter(base64, { x: 10, y: 10 }, 50);
    expect(result.rect).toEqual({ left: 0, top: 0, width: 50, height: 50 });
  });

  it('center near bottom-right edge shrinks width/height to fit', async () => {
    const base64 = await make200x200Base64(); // 200x200
    // center=(200, 200), size=50, half=25:
    //   left=max(0, min(175, 200))=175, top=175;
    //   left+width=225 > 200 → width=25, height 同理。
    const result = await cropByCenter(base64, { x: 200, y: 200 }, 50);
    expect(result.rect).toEqual({ left: 175, top: 175, width: 25, height: 25 });
  });

  it('center near bottom-right but crop fits → 完整裁剪', async () => {
    const base64 = await make200x200Base64(); // 200x200
    // center=(180, 180), size=40, half=20:
    //   left=max(0, min(160, 200))=160, top=160;
    //   left+width=200 ≤ 200 → 不动 → w=h=40
    const result = await cropByCenter(base64, { x: 180, y: 180 }, 40);
    expect(result.rect).toEqual({ left: 160, top: 160, width: 40, height: 40 });
  });

  it('回归: center 远超图像 + size 让 left 被夹到 imgW → 抛 "cannot fit"', async () => {
    // 真实失败用例的简化版:用一个足够大的图,让 center 越界足以让
    // `left = min(center.x - half, imgW) = imgW`,进而 width = 0 抛错。
    // 旧实现抛 "crop rect collapsed to zero size",新实现抛更明确的
    // "cannot fit crop of size ... at center (...)"。
    const base64 = await make200x200Base64(); // 200x200
    // center=(500, 500), size=50, half=25:
    //   left=max(0, min(475, 200))=200, top=200;
    //   left+width=250 > 200 → width=0 → 抛。
    await expect(cropByCenter(base64, { x: 500, y: 500 }, 50)).rejects.toThrow(
      /cannot fit crop of size 50/,
    );
  });

  it('center 远超图像,即便 size 比图小也 → 抛 "cannot fit"', async () => {
    // 200x200 图,center=(1000, 1000), size=50:
    //   left=max(0, min(975, 200))=200, top=200;
    //   left+width=250 > 200 → width=0 → 抛。
    const base64 = await make200x200Base64();
    await expect(
      cropByCenter(base64, { x: 1000, y: 1000 }, 50),
    ).rejects.toThrow(/cannot fit crop of size 50/);
  });

  it('size 比图大但 center 在图内 → 缩小到图大小,不抛', async () => {
    // 200x200 图,center=(100, 100), size=500:
    //   left=max(0, min(-150, 200))=0, top=0;
    //   left+width=500 > 200 → width=200, height=200。
    const base64 = await make200x200Base64();
    const result = await cropByCenter(base64, { x: 100, y: 100 }, 500);
    expect(result.rect).toEqual({ left: 0, top: 0, width: 200, height: 200 });
  });

  it('returns scaled image when scale is provided', async () => {
    const base64 = await make200x200Base64();
    const result = await cropByCenter(base64, { x: 100, y: 100 }, 50, 2);
    // 50x50 crop + scale 2 → 输出 100x100
    expect(result.rect).toEqual({ left: 75, top: 75, width: 50, height: 50 });
    expect(result.width).toBe(100);
    expect(result.height).toBe(100);
  });
});
