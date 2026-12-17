const { MemberPhotoController } = require('../dist/members/member-photo.controller');
const { PrivateImages, privateImageLimit } = require('../dist/firebase/private-images.service');

function fixture() {
  const records = new Map([['members/test', {}]]);
  const doc = (path) => ({
    path, id: path.split('/').pop(),
    get: async () => ({
      id: path.split('/').pop(), exists: records.has(path),
      get: (key) => records.get(path)?.[key],
    }),
  });
  const db = {
    doc, collection: (name) => ({ doc: (id) => doc(name + '/' + (id || records.size)) }),
    getAll: (...refs) => Promise.all(refs.map((ref) => ref.get())),
    runTransaction: (callback) => callback({
      get: (ref) => ref.get(),
      delete: (ref) => records.delete(ref.path),
      create: (ref, data) => records.set(ref.path, data),
      set: (ref, data) => records.set(ref.path, { ...records.get(ref.path), ...data }),
    }),
  };
  const firebase = { db, firestoreImages: true };
  const controller = new MemberPhotoController(firebase, new PrivateImages(firebase));
  const upload = (buffer) => controller.upload('test', { buffer }, { uid: 'operator' });
  return { records, controller, upload };
}

test('multi-document JPEG downloads intact and replacement removes the old parts', async () => {
  const { records, controller, upload } = fixture();
  for (const size of [1444 * 1024, privateImageLimit, 1024]) {
    const buffer = Buffer.alloc(size, 42);
    buffer.set([255, 216, 255]);
    buffer[size - 1] = 7;
    await upload(buffer);
    const parts = [...records.values()].filter((row) => row.bytes);
    expect(parts.length).toBe(Math.ceil(size / (768 * 1024)));
    const response = { setHeader: jest.fn(), end: jest.fn() };
    await controller.download('test', response);
    expect(response.setHeader).toHaveBeenCalledWith('Content-Type', 'image/jpeg');
    expect(response.end.mock.calls[0][0].equals(buffer)).toBe(true);
  }
  expect([...records.values()].filter((row) => row.action === 'updatePhoto')).toHaveLength(3);
});

test('invalid, oversized and archived member uploads write nothing', async () => {
  const { records, upload } = fixture();
  await expect(upload(Buffer.from('text'))).rejects.toMatchObject({ status: 400 });
  await expect(upload(Buffer.alloc(privateImageLimit + 1))).rejects.toMatchObject({ status: 400 });
  records.get('members/test').isDeleted = true;
  await expect(upload(Buffer.from([255, 216, 255]))).rejects.toMatchObject({ status: 409 });
  expect(records.size).toBe(1);
});
