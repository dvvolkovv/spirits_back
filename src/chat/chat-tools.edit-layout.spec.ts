import { CHAT_TOOLS } from './chat-tools';

/**
 * 25.11: «круг пошире» на картинке слайда — две правки подряд вернули ту же
 * сцену, обе списались. Модель должна знать, что правка держит композицию, и
 * после неудачи не повторять её, а предложить перерисовку (бэклог 02cd82be).
 */
const description = () => (CHAT_TOOLS.find((t) => t.name === 'edit_image') as any).description as string;

describe('edit_image: правка не перестраивает сцену', () => {
  it('описание говорит, что композиция сохраняется', () => {
    expect(description()).toMatch(/Edits keep the composition/);
  });

  it('не повторять ту же правку, а предложить перерисовку через generate_image', () => {
    expect(description()).toMatch(/do not repeat the same edit/);
    expect(description()).toMatch(/redraw the scene with generate_image/);
  });
});
