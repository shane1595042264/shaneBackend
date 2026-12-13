import { describe, it, expect } from "vitest";
import { normalizeHumorUrl, normalizePlaylistUrl, platformForUrl } from "@/modules/humor/url";

// Every rule's shapes, edge cases included; the stability checks of both
// normalizers run over it.
const CORPUS = [
  "https://www.instagram.com/donovan_quinn55/reel/DWKKwwiD0Rr/",
  "https://instagram.com/reels/DWKKwwiD0Rr",
  "https://www.instagram.com/p/C1x2y3/?img_index=1",
  "https://www.instagram.com/explore/tags/笑/",
  "https://youtu.be/dQw4w9WgXcQ?si=x&t=30&list=PL1",
  "https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ&pp=ygU",
  "https://www.youtube.com/shorts/abc123?feature=share&t=4",
  "https://www.youtube.com/@h/",
  "https://www.youtube.com/",
  "https://youtu.be/",
  "https://youtu.be/?list=PL1&t=3",
  "https://youtu.be/abc&x=1",
  "https://youtu.be/live/abcDEF?t=3",
  "https://youtu.be/shorts/abc?t=3&list=L",
  "https://youtu.be/embed/abc?start=9",
  "https://www.youtube.com/watch?feature=share&pp=ygU",
  "https://www.youtube.com/watch?v=&list=PLx",
  "https://www.youtube.com/watch/abc?v=dQw4w9WgXcQ&list=L",
  "https://www.youtube.com/shorts/",
  "https://www.youtube.com/embed/videoseries?list=PLx",
  "https://www.instagram.com/share/reel/BAxyz123AbC/",
  "https://www.instagram.com/reel/AB^CD/",
  "https://x.com/someone/status/123/photo/1?s=20&t=Ab",
  "https://mobile.twitter.com/someone/",
  "https://www.tiktok.com/@kid/video/7300000000000000000?_r=1",
  "https://vt.tiktok.com/ZSabc123",
  "https://vm.tiktok.com/?_r=1",
  "https://vt.tiktok.com/a/b?_r=1",
  "https://vm.tiktok.com/@kid/video/7300000000000000000",
  "https://m.tiktok.com/v/7300000000000000000.html",
  "https://m.bilibili.com/video/BV1xx411c7mD/?p=2&share_source=copy_web&bbid=Z&ts=1",
  "https://b23.tv/AbCdEf?share_medium=android",
  "https://b23.tv/?x=1",
  "https://m.bilibili.com/bangumi/play/ep123?from_spmid=y",
  "http://example.com/a/?utm_source=x&id=3#top",
  "http://localhost:3000/clip?id=1",
  "https://example.com/clips/笑/",
  "https://example.com/^caret|pipe`tick{brace}",
  "https://www./",
  "http://www.:8080/x",
];

describe("platformForUrl", () => {
  it.each([
    ["https://www.youtube.com/watch?v=abc", "youtube"],
    ["https://youtube.com/shorts/abc", "youtube"],
    ["https://m.youtube.com/watch?v=abc", "youtube"],
    ["https://music.youtube.com/watch?v=abc", "youtube"],
    ["https://youtu.be/abc", "youtube"],
    ["https://www.instagram.com/reel/C1x2y3/", "instagram"],
    ["https://instagram.com/p/C1x2y3/", "instagram"],
    ["https://m.instagram.com/reel/C1x2y3/", "instagram"],
    ["https://www.bilibili.com/video/BV1xx411c7mD", "bilibili"],
    ["https://m.bilibili.com/video/BV1xx411c7mD", "bilibili"],
    ["https://b23.tv/AbCdEf", "bilibili"],
    ["https://www.tiktok.com/@someone/video/123", "tiktok"],
    ["https://m.tiktok.com/v/123.html", "tiktok"],
    ["https://vm.tiktok.com/ZMabc/", "tiktok"],
    ["https://vt.tiktok.com/ZSabc/", "tiktok"],
    ["https://x.com/someone/status/123", "x"],
    ["https://twitter.com/someone/status/123", "x"],
    ["https://www.twitter.com/someone/status/123", "x"],
    ["https://mobile.twitter.com/someone/status/123", "x"],
    ["https://mobile.x.com/someone/status/123", "x"],
    ["https://WWW.YOUTUBE.COM/watch?v=abc", "youtube"],
    ["HTTPS://MOBILE.TWITTER.COM/a/status/1", "x"],
    ["https://vimeo.com/123", "other"],
    ["https://notyoutube.com/watch?v=abc", "other"],
    ["https://youtube.com.evil.example/watch?v=abc", "other"],
    ["https://space.bilibili.com/123", "other"],
    ["https://youtube-nocookie.com/embed/abc", "other"],
  ])("%s -> %s", (url, platform) => {
    expect(platformForUrl(url)).toBe(platform);
  });

  it("is 'other' for something that is not a URL", () => {
    expect(platformForUrl("not a url")).toBe("other");
  });

  it("is 'other' for hosts named like Object.prototype keys", () => {
    expect(platformForUrl("http://constructor/")).toBe("other");
    expect(platformForUrl("http://__proto__/")).toBe("other");
    expect(platformForUrl("http://hasOwnProperty/")).toBe("other");
  });
});

describe("normalizeHumorUrl: the contract's examples", () => {
  it.each([
    ["https://www.instagram.com/donovan_quinn55/reel/DWKKwwiD0Rr/", "https://instagram.com/reel/DWKKwwiD0Rr/"],
    ["https://www.instagram.com/reel/DWKKwwiD0Rr/?igsh=abc", "https://instagram.com/reel/DWKKwwiD0Rr/"],
    ["https://instagram.com/reels/DWKKwwiD0Rr", "https://instagram.com/reel/DWKKwwiD0Rr/"],
    ["https://youtu.be/dQw4w9WgXcQ?si=x&t=30", "https://youtube.com/watch?v=dQw4w9WgXcQ&t=30"],
    ["https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ&pp=ygU", "https://youtube.com/watch?v=dQw4w9WgXcQ"],
    ["https://www.youtube.com/shorts/abc123?feature=share", "https://youtube.com/shorts/abc123"],
    ["https://x.com/someone/status/123/photo/1?s=20&t=Ab", "https://x.com/someone/status/123"],
    ["https://mobile.twitter.com/someone/status/123", "https://x.com/someone/status/123"],
    [
      "https://www.tiktok.com/@kid/video/7300000000000000000?_r=1&_t=8abc&is_from_webapp=1",
      "https://tiktok.com/@kid/video/7300000000000000000",
    ],
    [
      "https://m.bilibili.com/video/BV1xx411c7mD/?p=2&share_source=copy_web&bbid=Z&ts=1",
      "https://bilibili.com/video/BV1xx411c7mD?p=2",
    ],
    ["https://b23.tv/AbCdEf?share_medium=android", "https://b23.tv/AbCdEf"],
    ["http://example.com/a/?utm_source=x&id=3#top", "http://example.com/a/?id=3"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeHumorUrl(input)).toBe(expected);
  });

  it("stores the saved-collection link and every share of the same reel as one url", () => {
    const spellings = [
      "https://www.instagram.com/donovan_quinn55/reel/DWKKwwiD0Rr/",
      "https://www.instagram.com/reel/DWKKwwiD0Rr/?igsh=abc",
      "https://instagram.com/reels/DWKKwwiD0Rr",
      "https://m.instagram.com/reel/DWKKwwiD0Rr?utm_source=ig_web_copy_link",
      "http://instagram.com/tv/DWKKwwiD0Rr/#comments",
    ];
    expect(new Set(spellings.map(normalizeHumorUrl))).toEqual(new Set(["https://instagram.com/reel/DWKKwwiD0Rr/"]));
  });
});

describe("normalizeHumorUrl: general rules", () => {
  it("trims, lowercases the host and strips www.", () => {
    expect(normalizeHumorUrl("  https://WWW.Instagram.COM/reel/C1x2y3/  ")).toBe("https://instagram.com/reel/C1x2y3/");
    expect(normalizeHumorUrl("HTTPS://WWW.EXAMPLE.COM/Path?A=1")).toBe("https://example.com/Path?A=1");
  });

  it("keeps the path's case (ids are case-sensitive)", () => {
    expect(normalizeHumorUrl("https://www.bilibili.com/video/BV1xx411c7mD")).toBe(
      "https://bilibili.com/video/BV1xx411c7mD",
    );
  });

  it("rewrites known-platform links to https", () => {
    expect(normalizeHumorUrl("http://youtu.be/dQw4w9WgXcQ")).toBe("https://youtube.com/watch?v=dQw4w9WgXcQ");
    expect(normalizeHumorUrl("http://twitter.com/a/status/1")).toBe("https://x.com/a/status/1");
    expect(normalizeHumorUrl("http://www.bilibili.com/video/av170001")).toBe("https://bilibili.com/video/av170001");
  });

  it("drops credentials and the #fragment", () => {
    expect(normalizeHumorUrl("http://user:pw@Example.com:8080/a?b=1#x")).toBe("http://example.com:8080/a?b=1");
    expect(normalizeHumorUrl("https://user:pw@www.youtube.com/watch?v=abc#t=5")).toBe(
      "https://youtube.com/watch?v=abc",
    );
  });

  it("never strips the whole host: www. alone stays", () => {
    expect(normalizeHumorUrl("https://www./")).toBe("https://www./");
    expect(normalizeHumorUrl("http://WWW.:8080/x?si=1")).toBe("http://www.:8080/x");
    expect(normalizeHumorUrl("https://www.www./a")).toBe("https://www./a");
    expect(platformForUrl("https://www./")).toBe("other");
  });

  it("strips one leading www., as the contract says, so www.www.<platform> is not a fixed point", () => {
    // The one documented exception to the stability block below: each pass
    // strips one www., and the second pass lands on a platform host.
    expect(normalizeHumorUrl("https://www.www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    );
    expect(platformForUrl("https://www.www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("other");
    // routes.ts stores the platform of the stored url, not of the link as sent
    expect(platformForUrl(normalizeHumorUrl("https://www.www.youtube.com/watch?v=dQw4w9WgXcQ"))).toBe("youtube");
  });

  it("always percent-encodes | and ^ in the path, whichever parser saw the link", () => {
    // Chrome encodes "|" and Bun does not; Node does not encode "^". The add
    // form sends the browser's href, an agent may post the raw link.
    const raw = "https://example.com/^caret|pipe`tick{brace}";
    const encoded = "https://example.com/%5Ecaret%7Cpipe%60tick%7Bbrace%7D";
    expect(normalizeHumorUrl(raw)).toBe(encoded);
    expect(normalizeHumorUrl(encoded)).toBe(encoded);
    expect(normalizeHumorUrl("https://www.instagram.com/reel/AB^CD/")).toBe("https://instagram.com/reel/AB%5ECD/");
    expect(normalizeHumorUrl("https://x.com/a|b/status/1/photo/1")).toBe("https://x.com/a%7Cb/status/1");
    // the query is left as written (every parser agrees there)
    expect(normalizeHumorUrl("https://example.com/a?q=a|b^c")).toBe("https://example.com/a?q=a|b^c");
  });

  it("throws on something that is not a URL (routes.ts validates first)", () => {
    expect(() => normalizeHumorUrl("not a url")).toThrow();
  });
});

describe("normalizeHumorUrl: youtube", () => {
  it.each([
    [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&si=XYZ&feature=shared&utm_medium=x",
      "https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
    ],
    ["https://youtu.be/dQw4w9WgXcQ/", "https://youtube.com/watch?v=dQw4w9WgXcQ"],
    ["https://youtu.be/dQw4w9WgXcQ?list=PL123&si=abc", "https://youtube.com/watch?v=dQw4w9WgXcQ&list=PL123"],
    // order is v, list, t whatever the input order
    ["https://www.youtube.com/watch?t=10&list=PL1&index=2&v=abc", "https://youtube.com/watch?v=abc&list=PL1&t=10"],
    // start is t's alias; t wins when both are there
    ["https://www.youtube.com/watch?v=abc&start=30", "https://youtube.com/watch?v=abc&t=30"],
    ["https://www.youtube.com/watch?v=abc&start=30&t=5", "https://youtube.com/watch?v=abc&t=5"],
    ["https://www.youtube.com/watch?v=abc&t=&start=30", "https://youtube.com/watch?v=abc&t=30"],
    ["https://music.youtube.com/watch?v=abc&list=RDAMVM&feature=share", "https://youtube.com/watch?v=abc&list=RDAMVM"],
    ["https://www.youtube.com/watch/?v=abc&ab_channel=Someone", "https://youtube.com/watch?v=abc"],
    ["https://www.youtube.com/live/abcDEF_-123?si=x&feature=share", "https://youtube.com/watch?v=abcDEF_-123"],
    ["https://www.youtube.com/embed/abc?start=30&autoplay=1&rel=0", "https://youtube.com/watch?v=abc&t=30"],
    ["https://youtube.com/shorts/abc123/", "https://youtube.com/shorts/abc123"],
    ["https://m.youtube.com/shorts/abc123?t=3&si=q", "https://youtube.com/shorts/abc123?t=3"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeHumorUrl(input)).toBe(expected);
  });

  it("keeps only the list param on channel, @handle and playlist pages, trailing slash removed", () => {
    expect(normalizeHumorUrl("https://www.youtube.com/@SomeHandle/?si=x")).toBe("https://youtube.com/@SomeHandle");
    expect(normalizeHumorUrl("https://www.youtube.com/channel/UC123/videos/")).toBe(
      "https://youtube.com/channel/UC123/videos",
    );
    expect(normalizeHumorUrl("https://m.youtube.com/playlist?list=PL1&si=x&feature=share")).toBe(
      "https://youtube.com/playlist?list=PL1",
    );
    expect(normalizeHumorUrl("https://www.youtube.com/@h//")).toBe("https://youtube.com/@h");
    expect(normalizeHumorUrl("https://www.youtube.com/")).toBe("https://youtube.com");
  });

  it("takes the first non-empty value of a repeated param", () => {
    expect(normalizeHumorUrl("https://www.youtube.com/watch?v=&v=first&v=second&t=1&t=2")).toBe(
      "https://youtube.com/watch?v=first&t=1",
    );
  });

  it("drops empty pairs left by '&&'", () => {
    expect(normalizeHumorUrl("https://youtube.com/watch?v=abc&&si=1&")).toBe("https://youtube.com/watch?v=abc");
  });

  it("treats a clip shape with no usable id as any other path (youtube.com, list only), without throwing", () => {
    expect(normalizeHumorUrl("https://youtu.be/")).toBe("https://youtube.com");
    expect(normalizeHumorUrl("http://youtu.be/?si=abc&x=1")).toBe("https://youtube.com");
    expect(normalizeHumorUrl("https://www.youtube.com/watch?feature=share&pp=ygU")).toBe("https://youtube.com/watch");
    expect(normalizeHumorUrl("https://www.youtube.com/watch?app=desktop&feature=share")).toBe(
      "https://youtube.com/watch",
    );
    expect(normalizeHumorUrl("https://www.youtube.com/watch?v=&list=PLx")).toBe("https://youtube.com/watch?list=PLx");
    expect(normalizeHumorUrl("https://m.youtube.com/watch?v=")).toBe("https://youtube.com/watch");
    expect(normalizeHumorUrl("https://music.youtube.com/watch?feature=x")).toBe("https://youtube.com/watch");
    expect(normalizeHumorUrl("https://www.youtube.com/shorts/")).toBe("https://youtube.com/shorts");
    expect(normalizeHumorUrl("https://www.youtube.com/shorts/abc123/extra?si=1&t=3")).toBe(
      "https://youtube.com/shorts/abc123/extra",
    );
    expect(normalizeHumorUrl("https://youtu.be/abc/extra")).toBe("https://youtube.com/abc/extra");
  });

  it("does not rebuild a query around a malformed id", () => {
    // '&' and '=' are legal in a path segment; as a v value they would split.
    expect(normalizeHumorUrl("https://youtu.be/abc&x=1")).toBe("https://youtube.com/abc&x=1");
    expect(normalizeHumorUrl("https://youtube.com/watch?v=a%26b&si=1")).toBe("https://youtube.com/watch");
  });

  it("reads youtu.be's other paths as youtube.com paths", () => {
    expect(normalizeHumorUrl("https://youtu.be/live/abcDEF?t=3&si=x")).toBe("https://youtube.com/watch?v=abcDEF&t=3");
    expect(normalizeHumorUrl("https://youtu.be/shorts/abc?t=3&list=L")).toBe(
      "https://youtube.com/shorts/abc?list=L&t=3",
    );
  });

  it("keeps /embed/videoseries as the playlist player it is", () => {
    expect(normalizeHumorUrl("https://www.youtube.com/embed/videoseries?list=PLx&si=1")).toBe(
      "https://youtube.com/embed/videoseries?list=PLx",
    );
  });
});

describe("normalizeHumorUrl: instagram", () => {
  it.each([
    ["https://www.instagram.com/p/C1x2y3/?img_index=1&igsh=x", "https://instagram.com/p/C1x2y3/"],
    ["https://www.instagram.com/someone/p/C1x2y3", "https://instagram.com/p/C1x2y3/"],
    ["https://www.instagram.com/tv/C1x2y3/", "https://instagram.com/reel/C1x2y3/"],
    ["https://m.instagram.com/reel/C1x2y3//", "https://instagram.com/reel/C1x2y3/"],
    ["https://www.instagram.com/someone/reels/C1x2y3/?hl=en", "https://instagram.com/reel/C1x2y3/"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeHumorUrl(input)).toBe(expected);
  });

  it("does not read a route (share, stories, explore) as the username segment", () => {
    // /share/reel/<token>/ is a share link; its token is not the shortcode.
    expect(normalizeHumorUrl("https://www.instagram.com/share/reel/BAxyz123AbC/?igsh=x")).toBe(
      "https://instagram.com/share/reel/BAxyz123AbC/",
    );
    expect(normalizeHumorUrl("https://www.instagram.com/share/p/BAxyz123AbC/")).toBe(
      "https://instagram.com/share/p/BAxyz123AbC/",
    );
    expect(normalizeHumorUrl("https://www.instagram.com/stories/reel/3500000000000000000/")).toBe(
      "https://instagram.com/stories/reel/3500000000000000000/",
    );
    expect(normalizeHumorUrl("https://www.instagram.com/Share/reel/BAxyz123AbC/")).toBe(
      "https://instagram.com/Share/reel/BAxyz123AbC/",
    );
    expect(normalizeHumorUrl("https://www.instagram.com/explore/p/abc/")).toBe("https://instagram.com/explore/p/abc/");
    // a username that merely starts like one is still a username
    expect(normalizeHumorUrl("https://www.instagram.com/shareholder/reel/DWKKwwiD0Rr/")).toBe(
      "https://instagram.com/reel/DWKKwwiD0Rr/",
    );
  });

  it("keeps other paths as they are, query dropped", () => {
    expect(normalizeHumorUrl("https://www.instagram.com/donovan_quinn55/?hl=en")).toBe(
      "https://instagram.com/donovan_quinn55/",
    );
    expect(normalizeHumorUrl("https://www.instagram.com/someone/saved/funny-ah-video/17900000000000000/")).toBe(
      "https://instagram.com/someone/saved/funny-ah-video/17900000000000000/",
    );
    expect(normalizeHumorUrl("https://www.instagram.com/reels/audio/123/?igsh=x")).toBe(
      "https://instagram.com/reels/audio/123/",
    );
    // a missing shortcode is just another path
    expect(normalizeHumorUrl("https://www.instagram.com/reel/")).toBe("https://instagram.com/reel/");
  });

  it("percent-encodes a non-ASCII path once and keeps it stable", () => {
    expect(normalizeHumorUrl("https://www.instagram.com/explore/tags/笑/?igsh=x")).toBe(
      "https://instagram.com/explore/tags/%E7%AC%91/",
    );
  });
});

describe("normalizeHumorUrl: tiktok", () => {
  it.each([
    [
      "https://www.tiktok.com/@kid/photo/7311111111111111111?lang=en",
      "https://tiktok.com/@kid/photo/7311111111111111111",
    ],
    ["https://m.tiktok.com/@kid/video/7300000000000000000/", "https://tiktok.com/@kid/video/7300000000000000000"],
    ["https://vm.tiktok.com/ZMabc123?_r=1", "https://vm.tiktok.com/ZMabc123/"],
    ["https://vt.tiktok.com/ZSabc123//", "https://vt.tiktok.com/ZSabc123/"],
    ["https://m.tiktok.com/v/7300000000000000000.html?_r=1&u_code=x", "https://tiktok.com/v/7300000000000000000.html"],
    ["https://www.tiktok.com/@kid?lang=en&is_from_webapp=1", "https://tiktok.com/@kid"],
    ["https://www.tiktok.com/@kid/video/", "https://tiktok.com/@kid/video/"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeHumorUrl(input)).toBe(expected);
  });

  it("treats a short link that is not one code as any other path (tiktok.com, no query)", () => {
    expect(normalizeHumorUrl("https://vm.tiktok.com/?_r=1&utm_source=x")).toBe("https://tiktok.com/");
    expect(normalizeHumorUrl("https://vt.tiktok.com/a/b?_r=1")).toBe("https://tiktok.com/a/b");
  });

  it("reads a video link on a short-link host as the video", () => {
    expect(normalizeHumorUrl("https://vm.tiktok.com/@kid/video/7300000000000000000?_r=1")).toBe(
      "https://tiktok.com/@kid/video/7300000000000000000",
    );
  });
});

describe("normalizeHumorUrl: x", () => {
  it.each([
    ["https://twitter.com/someone/status/123?s=20&t=Ab", "https://x.com/someone/status/123"],
    ["https://www.twitter.com/someone/status/123/video/1", "https://x.com/someone/status/123"],
    ["https://mobile.x.com/someone/status/123/analytics", "https://x.com/someone/status/123"],
    ["https://x.com/someone/status/123/", "https://x.com/someone/status/123"],
    ["https://x.com/a/status/1?UTM_Source=tw&S=19&SI=x", "https://x.com/a/status/1"],
    ["https://twitter.com/someone/?lang=en", "https://x.com/someone"],
    ["https://x.com/", "https://x.com"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeHumorUrl(input)).toBe(expected);
  });
});

describe("normalizeHumorUrl: bilibili", () => {
  it("keeps only p then t on a video and drops the mobile share's tracking", () => {
    expect(
      normalizeHumorUrl(
        "https://m.bilibili.com/video/BV1xx411c7mD?spm_id_from=333.1007&vd_source=abc&share_from=ugc" +
          "&share_plat=android&share_session_id=x&share_tag=s_i&unique_k=Q&timestamp=1&buvid=b&mid=9" +
          "&up_id=1&plat_id=2&from_spmid=x&is_story_h5=false&t=12&p=3",
      ),
    ).toBe("https://bilibili.com/video/BV1xx411c7mD?p=3&t=12");
  });

  it.each([
    ["https://www.bilibili.com/video/av170001/?t=30&p=1", "https://bilibili.com/video/av170001?p=1&t=30"],
    ["https://www.bilibili.com/video/BV1xx411c7mD//", "https://bilibili.com/video/BV1xx411c7mD"],
    ["https://www.bilibili.com/video/BV1xx411c7mD?p=2&p=5", "https://bilibili.com/video/BV1xx411c7mD?p=2"],
    ["https://b23.tv/AbCdEf/", "https://b23.tv/AbCdEf"],
    // other paths keep the path and lose only the generic tracking params
    [
      "https://m.bilibili.com/bangumi/play/ep123?spm_id_from=x&from_spmid=y",
      "https://bilibili.com/bangumi/play/ep123?from_spmid=y",
    ],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeHumorUrl(input)).toBe(expected);
  });

  it("treats b23.tv with no code as any other path: host kept, generic tracking params dropped", () => {
    expect(normalizeHumorUrl("https://b23.tv/?share_medium=android")).toBe("https://b23.tv/");
    expect(normalizeHumorUrl("http://b23.tv/?x=1&share_source=y")).toBe("https://b23.tv/?x=1");
    expect(normalizeHumorUrl("https://b23.tv/a/b?share_medium=x&y=1")).toBe("https://b23.tv/a/b?y=1");
  });

  it("makes a desktop and a mobile share of the same video identical", () => {
    const desktop = normalizeHumorUrl(
      "https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007&vd_source=abc123",
    );
    const mobile = normalizeHumorUrl("https://m.bilibili.com/video/BV1xx411c7mD?share_source=copy_web&bbid=Z&ts=1");
    expect(desktop).toBe("https://bilibili.com/video/BV1xx411c7mD");
    expect(mobile).toBe(desktop);
  });
});

describe("normalizeHumorUrl: other hosts", () => {
  it("keeps the scheme, port and path as given", () => {
    expect(normalizeHumorUrl("http://localhost:3000/clip/?id=1&fbclid=x")).toBe("http://localhost:3000/clip/?id=1");
    expect(normalizeHumorUrl("https://Example.com:8443/a/b/")).toBe("https://example.com:8443/a/b/");
    // a default port is not a port
    expect(normalizeHumorUrl("https://example.com:443/a")).toBe("https://example.com/a");
  });

  it("drops the generic tracking params case-insensitively, utm_* and the click ids included", () => {
    expect(
      normalizeHumorUrl("https://vimeo.com/123?UTM_Source=a&utm_campaign=b&GCLID=c&fbclid=d&IGSHID=e&SI=f&h=keep"),
    ).toBe("https://vimeo.com/123?h=keep");
    expect(normalizeHumorUrl("https://vimeo.com/123?utm_source=a&si=b")).toBe("https://vimeo.com/123");
  });

  it("keeps kept params in their original order, spelling and encoding, repeats included", () => {
    expect(normalizeHumorUrl("https://example.com/s?q=a%20b+c&utm_campaign=z&Z=1&a=2&q=again")).toBe(
      "https://example.com/s?q=a%20b+c&Z=1&a=2&q=again",
    );
  });

  it("percent-encodes a non-ASCII path", () => {
    expect(normalizeHumorUrl("https://example.com/clips/笑/?si=x")).toBe("https://example.com/clips/%E7%AC%91/");
  });

  it("does not trip over hosts named like Object.prototype keys", () => {
    expect(normalizeHumorUrl("http://constructor/a?si=1&b=2")).toBe("http://constructor/a?b=2");
  });
});

describe("normalizeHumorUrl: stability", () => {

  it.each(CORPUS)("is idempotent: %s", (input) => {
    const once = normalizeHumorUrl(input);
    expect(normalizeHumorUrl(once)).toBe(once);
  });

  it.each(CORPUS)("keeps the platform: %s", (input) => {
    expect(platformForUrl(normalizeHumorUrl(input))).toBe(platformForUrl(input));
  });
});

describe("normalizePlaylistUrl", () => {
  const SAVED = "https://instagram.com/douvleplus/saved/funny-ah-video/17906349777035052";

  it("stores an Instagram saved collection pasted with and without the trailing slash as one url", () => {
    const spellings = [
      "https://www.instagram.com/douvleplus/saved/funny-ah-video/17906349777035052/?igsh=abc",
      "https://instagram.com/douvleplus/saved/funny-ah-video/17906349777035052",
      "https://instagram.com/douvleplus/saved/funny-ah-video/17906349777035052/",
      "https://m.instagram.com/douvleplus/saved/funny-ah-video/17906349777035052//#top",
    ];
    expect(new Set(spellings.map(normalizePlaylistUrl))).toEqual(new Set([SAVED]));
  });

  it("leaves the clip contract alone: normalizeHumorUrl still keeps that slash", () => {
    expect(normalizeHumorUrl(`${SAVED}/?igsh=abc`)).toBe(`${SAVED}/`);
    expect(normalizeHumorUrl(SAVED)).toBe(SAVED);
  });

  it.each([
    [`${SAVED}/`, SAVED],
    ["https://instagram.com/", "https://instagram.com"],
    ["https://www.instagram.com", "https://instagram.com"],
    ["https://youtube.com/playlist?list=PL1", "https://youtube.com/playlist?list=PL1"],
    ["https://www.youtube.com/playlist/?list=PL1&si=x", "https://youtube.com/playlist?list=PL1"],
    ["https://space.bilibili.com/1/favlist/?fid=2", "https://space.bilibili.com/1/favlist?fid=2"],
    ["https://space.bilibili.com/1/favlist?fid=2&spm_id_from=x", "https://space.bilibili.com/1/favlist?fid=2"],
    [
      "https://www.tiktok.com/@kid/collection/funny-7300000000000000000/?is_from_webapp=1",
      "https://tiktok.com/@kid/collection/funny-7300000000000000000",
    ],
    ["https://m.bilibili.com/medialist/detail/ml123/?spm_id_from=x", "https://bilibili.com/medialist/detail/ml123"],
    ["https://x.com/i/lists/123/", "https://x.com/i/lists/123"],
    ["http://localhost:3000/lists/7/?id=1&utm_source=x", "http://localhost:3000/lists/7?id=1"],
    ["https://example.com/a//", "https://example.com/a"],
    ["https://example.com//", "https://example.com"],
    ["https://example.com/?a=1", "https://example.com?a=1"],
    // a clip link registered as a playlist loses its slash too
    ["https://www.instagram.com/reel/DWKKwwiD0Rr/", "https://instagram.com/reel/DWKKwwiD0Rr"],
    ["https://vm.tiktok.com/ZMabc123/", "https://vm.tiktok.com/ZMabc123"],
    // the catch-alls that end on the bare host
    ["https://vm.tiktok.com/?_r=1", "https://tiktok.com"],
    ["https://b23.tv/?x=1", "https://b23.tv?x=1"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizePlaylistUrl(input)).toBe(expected);
  });

  it("never touches the query, slashes in it included", () => {
    expect(normalizePlaylistUrl("https://example.com/list/?next=/a/b/")).toBe("https://example.com/list?next=/a/b/");
    expect(normalizePlaylistUrl("https://example.com/?path=/")).toBe("https://example.com?path=/");
    expect(normalizePlaylistUrl("https://example.com/l?a=1&b=/")).toBe("https://example.com/l?a=1&b=/");
  });

  it("strips only after the host: https:// and a lone www. host stay", () => {
    expect(normalizePlaylistUrl("https://www./")).toBe("https://www.");
    expect(normalizePlaylistUrl("http://WWW.:8080/?si=1")).toBe("http://www.:8080");
    expect(normalizePlaylistUrl("http://www.:8080/x/")).toBe("http://www.:8080/x");
    expect(platformForUrl(normalizePlaylistUrl("https://www./"))).toBe("other");
    expect(normalizePlaylistUrl("http://[::1]:3000/a/")).toBe("http://[::1]:3000/a");
  });

  it("inherits normalizeHumorUrl's one exception: a second leading www. goes on the next pass", () => {
    const once = normalizePlaylistUrl("https://www.www.instagram.com/a/saved/b/1/");
    expect(once).toBe("https://www.instagram.com/a/saved/b/1");
    expect(normalizePlaylistUrl(once)).toBe("https://instagram.com/a/saved/b/1");
    // routes.ts stores the platform of the stored url
    expect(platformForUrl(once)).toBe("instagram");
  });

  const inputs = [
    ...CORPUS,
    `${SAVED}/?igsh=abc`,
    "https://instagram.com/",
    "https://space.bilibili.com/1/favlist/?fid=2",
    "https://example.com/list/?next=/a/b/",
    "https://example.com//",
    "http://[::1]:3000/a/",
  ];

  it.each(["", "   ", "not a url", "  instagram.com/a/saved/b/1/  ", "https://", "http://a b/"])(
    "never throws on what new URL rejects, and hands it back trimmed as a fixed point: %j",
    (input) => {
      expect(() => normalizeHumorUrl(input)).toThrow();
      const once = normalizePlaylistUrl(input);
      expect(once).toBe(input.trim());
      expect(normalizePlaylistUrl(once)).toBe(once);
    },
  );

  it.each(inputs)("never throws, and gives a url that parses: %s", (input) => {
    expect(() => normalizePlaylistUrl(input)).not.toThrow();
    expect(() => new URL(normalizePlaylistUrl(input))).not.toThrow();
  });

  it.each(inputs)("is idempotent: %s", (input) => {
    const once = normalizePlaylistUrl(input);
    expect(normalizePlaylistUrl(once)).toBe(once);
  });

  it.each(inputs)("gives the platform normalizeHumorUrl gives: %s", (input) => {
    expect(platformForUrl(normalizePlaylistUrl(input))).toBe(platformForUrl(normalizeHumorUrl(input)));
  });

  it.each(inputs)("only removes trailing slashes from normalizeHumorUrl's path: %s", (input) => {
    const clip = normalizeHumorUrl(input);
    const playlist = normalizePlaylistUrl(input);
    const split = (u: string) => {
      const q = u.indexOf("?");
      return q === -1 ? [u, ""] : [u.slice(0, q), u.slice(q)];
    };
    const [clipHead, clipQuery] = split(clip);
    const [playlistHead, playlistQuery] = split(playlist);
    expect(playlistQuery).toBe(clipQuery);
    expect(clipHead.startsWith(playlistHead)).toBe(true);
    expect(clipHead.slice(playlistHead.length)).toMatch(/^\/*$/);
    expect(playlistHead.endsWith("/")).toBe(false);
  });
});
