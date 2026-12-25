#pragma once
#define major(d) (((unsigned)(d) >> 8) & 0xfff)
#define minor(d) (((unsigned)(d) & 0xff) | (((unsigned)(d) & 0xfff00000) >> 12))
#define makedev(a, b) (((a) << 8) | (b))
