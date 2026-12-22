/* SAA-361 workload app for a disposable test desktop. Each key press flips a 64x64
 * marker at (0,0) and draws a character (typing). SIGUSR1 starts a 30 fps 640x360
 * "video" at (0,128) from pre-rendered frames, SIGUSR2 stops it. Three 32x32 squares
 * under the video carry the frame number mod 8. `latapp probe N` injects N keys with
 * XTest and prints the microseconds each took to show on this X server. */
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/keysym.h>
#include <X11/extensions/XTest.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define W 640
#define H 360
#define NF 32
#define FPS 30

static volatile sig_atomic_t video = 0;
static void on_sig(int s) { video = (s == SIGUSR1); }

static long long now_us(void) {
  struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000000LL + t.tv_nsec / 1000;
}

static unsigned long marker(Display *d) {
  XImage *i = XGetImage(d, DefaultRootWindow(d), 32, 32, 1, 1, AllPlanes, ZPixmap);
  unsigned long p = XGetPixel(i, 0, 0);
  XDestroyImage(i);
  return p;
}

static int probe(Display *d, int n) {
  KeyCode k = XKeysymToKeycode(d, XK_a);
  for (int i = 0; i < n; i++) {
    unsigned long before = marker(d);
    long long t0 = now_us();
    XTestFakeKeyEvent(d, k, True, 0);
    XTestFakeKeyEvent(d, k, False, 0);
    XFlush(d);
    while (marker(d) == before && now_us() - t0 < 3000000) usleep(200);
    printf("%lld\n", now_us() - t0);
    usleep(50000);
  }
  return 0;
}

/* Photograph-like content (smooth gradients, moving shapes, grain) so that guacd's
 * lossy/lossless choice sees something closer to video than flat colour. */
static void render(Display *d, Pixmap pm, GC gc, int f) {
  Visual *v = DefaultVisual(d, DefaultScreen(d));
  int depth = DefaultDepth(d, DefaultScreen(d));
  XImage *im = XCreateImage(d, v, depth, ZPixmap, 0, malloc(W * H * 4), W, H, 32, 0);
  unsigned seed = 12345u + f;
  for (int y = 0; y < H; y++)
    for (int x = 0; x < W; x++) {
      seed = seed * 1103515245u + 12345u;
      int g = (seed >> 16) & 15;
      int r = (x + f * 20) % 512; if (r > 255) r = 511 - r;
      int gg = (y * 2 + f * 16) % 512; if (gg > 255) gg = 511 - gg;
      int b = ((x + y) / 2 + f * 8) % 512; if (b > 255) b = 511 - b;
      int dx = x - (f * W / NF), dy = y - H / 2;
      if (dx * dx + dy * dy < 80 * 80) { r = 255 - r; gg = 255 - gg; }
      r = (r + g) > 255 ? 255 : r + g;
      XPutPixel(im, x, y, ((unsigned long)r << 16) | ((unsigned long)gg << 8) | b);
    }
  XPutImage(d, pm, gc, im, 0, 0, 0, 0, W, H);
  XDestroyImage(im);
}

int main(int argc, char **argv) {
  Display *d = XOpenDisplay(NULL);
  for (int i = 0; !d && i < 50; i++) { usleep(100000); d = XOpenDisplay(NULL); }
  if (!d) { fprintf(stderr, "no display\n"); return 1; }
  if (argc > 2 && !strcmp(argv[1], "probe")) return probe(d, atoi(argv[2]));
  int s = DefaultScreen(d);
  unsigned long white = WhitePixel(d, s), black = BlackPixel(d, s);
  XSetWindowAttributes a = { .override_redirect = True, .background_pixel = 0x203040,
                             .event_mask = KeyPressMask | ExposureMask | StructureNotifyMask };
  Window w = XCreateWindow(d, RootWindow(d, s), 0, 0, 2560, 1600, 0, CopyFromParent, InputOutput,
                           CopyFromParent, CWOverrideRedirect | CWBackPixel | CWEventMask, &a);
  GC gc = XCreateGC(d, w, 0, NULL);
  Pixmap frames[NF];
  for (int f = 0; f < NF; f++) {
    frames[f] = XCreatePixmap(d, w, W, H, DefaultDepth(d, s));
    render(d, frames[f], gc, f);
  }
  signal(SIGUSR1, on_sig);
  signal(SIGUSR2, on_sig);
  XMapRaised(d, w);
  int on = 0, typed = 0, frame = 0, was = 0;
  long long next = now_us();
  struct pollfd fd = { ConnectionNumber(d), POLLIN, 0 };
  for (;;) {
    while (XPending(d)) {
      XEvent e; XNextEvent(d, &e);
      if (e.type == KeyPress) {
        on = !on;
        XSetForeground(d, gc, on ? white : black);
        XFillRectangle(d, w, gc, 0, 0, 64, 64);
        int col = typed % 100, row = (typed / 100) % 12;
        XSetForeground(d, gc, white);
        if (col == 0) XClearArea(d, w, 0, 540 + row * 14 - 11, 1000, 14, False);
        char c = 'a' + typed % 26;
        XDrawString(d, w, gc, 8 + col * 8, 540 + row * 14, &c, 1);
        typed++;
      } else if (e.type == Expose || e.type == MapNotify) {
        XSetForeground(d, gc, on ? white : black);
        XFillRectangle(d, w, gc, 0, 0, 64, 64);
      }
    }
    XSetInputFocus(d, w, RevertToPointerRoot, CurrentTime);
    XFlush(d);
    int wait = 200;
    if (video) {
      long long t = now_us();
      if (!was || t - next > 200000) next = t;
      if (t >= next) {
        XCopyArea(d, frames[frame % NF], w, gc, 0, 0, W, H, 0, 128);
        for (int b = 0; b < 3; b++) {
          XSetForeground(d, gc, (frame >> b) & 1 ? white : black);
          XFillRectangle(d, w, gc, b * 32, 128 + H, 32, 32);
        }
        frame++;
        next += 1000000 / FPS;
        XFlush(d);
      }
      wait = (int)((next - now_us()) / 1000);
      if (wait < 1) wait = 1;
    }
    was = video;
    poll(&fd, 1, wait);
  }
}
