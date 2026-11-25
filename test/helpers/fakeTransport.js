'use strict';

const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

/**
 * 假的 http / https 传输实现，形状与 Node 的 http.request 一致。
 * routes(url, options) 返回响应描述；返回 undefined 表示连接失败。
 *   { status, headers, body, errorAfter }
 *   body 可以是字符串、Buffer，或分块数组（逐块异步推送，用来测试下载进度和中断）。
 */
function createFakeTransport(routes) {
  const calls = [];

  function request(url, options, callback) {
    calls.push({ url: url.toString(), urlObject: url, method: options.method, headers: { ...options.headers } });
    const route = routes(url.toString(), options) || null;
    const req = new EventEmitter();
    let res = null;
    let ended = false;

    req.setTimeout = () => req;
    req.write = () => true;
    req.destroy = (err) => {
      if (res && !ended) {
        const error = err || Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        res.destroy(error);
      } else if (err) {
        req.emit('error', err);
      }
      req.emit('close');
    };
    req.end = () => {
      process.nextTick(() => {
        if (!route) {
          req.emit('error', Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
          return;
        }
        res = new Readable({ read() {} });
        res.statusCode = route.status;
        res.headers = route.headers || {};
        res.on('end', () => {
          ended = true;
        });
        callback(res);
        const body = route.body;
        if (body == null) {
          res.push(null);
          return;
        }
        if (Array.isArray(body)) {
          body.forEach((chunk, index) => setTimeout(() => res.push(Buffer.from(chunk)), index * 5));
          setTimeout(() => {
            if (route.errorAfter) res.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
            else res.push(null);
          }, body.length * 5);
          return;
        }
        res.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
        res.push(null);
      });
      return req;
    };
    return req;
  }

  return { calls, http: { request }, https: { request } };
}

/** 生成带自增计数的假时钟，配合客户端的限速逻辑使用。起点取真实当前时间，避免算出来的过期时间被当成已过期。 */
function createFakeClock() {
  const state = { now: Date.now() };
  const sleeps = [];
  return {
    state,
    sleeps,
    now: () => state.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      state.now += ms;
    },
  };
}

module.exports = { createFakeTransport, createFakeClock };
