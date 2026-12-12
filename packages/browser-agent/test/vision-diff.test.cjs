const test = require('node:test')
const assert = require('node:assert/strict')
const { encode } = require('jpeg-js')
const { chooseRegion, compareFrames, hashFrame } = require('../dist/core')
const { screenshotArgs } = require('../dist/core/vision-capture')
const { vision } = require('./fixtures.cjs')

function jpeg(reverse) {
  const width = 160, height = 128
  const data = Buffer.alloc(width*height*4)
  for (let i=0;i<width*height;i++) data.fill(reverse ? 255-(i%width) : (i%width), i*4, i*4+4)
  return encode({data,width,height},vision.jpegQuality).data.toString('base64')
}
test('largest eligible video is cropped and scaled, otherwise only the signed safety region is eligible', () => {
  const large = {x:10,y:15,width:1920,height:1080}
  const small = {x:8,y:10,width:140,height:120}
  const invalid = {x:8,y:10,width:139,height:999}
  assert.equal(chooseRegion([large,invalid,small],vision,small),large)
  assert.equal(chooseRegion([small,invalid],vision,large),small)
  assert.equal(chooseRegion([invalid],vision),undefined)
  assert.equal(chooseRegion([],vision,small),small)
  const args = screenshotArgs(large,vision,2)
  assert.equal(args.clip.width * args.clip.scale * 2,840)
  assert.equal(args.quality,62)
})
test('10 static JPEGs skip repeats and a gradient reversal changes every dHash bit', () => {
  let previous
  for (let i=0;i<10;i++) {
    const hash = hashFrame(jpeg(false),vision)
    const delta = compareFrames(previous,hash,vision.diffThreshold)
    assert.equal(delta.frameChanged,i===0)
    assert.equal(delta.frameDiffScore,i===0?64:0)
    previous=hash
  }
  assert.deepEqual(compareFrames(previous,hashFrame(jpeg(true),vision),vision.diffThreshold),{frameChanged:true,frameDiffScore:64})
  assert.throws(()=>hashFrame(jpeg(true),{...vision,maxWidth:100}),/FRAME_TOO_WIDE/)
})
