import { useState } from 'react';
import { Search, X } from 'lucide-react';
import { Pill, SearchField } from '@coworker/ui/primitives';
import { FilterBar } from '@coworker/ui/patterns';
import { useText } from '../text';
import { Demo, Row } from '../ui';

type Scope = 'all' | 'people' | 'rooms';

export function FiltersSection() {
  const text = useText();
  const [scope, setScope] = useState<Scope>('all');
  const [pinned, setPinned] = useState(false);
  const [query, setQuery] = useState('');
  const [filtered, setFiltered] = useState('');
  return (
    <>
      <Demo
        title={['Pill 与 FilterBar', 'Pill and FilterBar']}
        caption={[
          'Pill 用按下状态表达开关；FilterBar 把一组互斥的 Pill 组合成筛选条。',
          'Pill expresses a toggle with its pressed state; FilterBar arranges mutually exclusive Pills into a filter row.',
        ]}
      >
        <Row>
          <FilterBar<Scope>
            label={text('筛选范围')}
            value={scope}
            onChange={setScope}
            activeClassName="demo-filter-active"
            options={[
              { value: 'all', label: text('全部', 'All') },
              { value: 'people', label: text('人物', 'People') },
              { value: 'rooms', label: text('房间', 'Rooms'), disabled: true },
            ]}
          />
          <Pill pressed={pinned} onClick={() => setPinned(!pinned)}>
            {pinned ? text('已置顶', 'Pinned') : text('置顶', 'Pin')}
          </Pill>
        </Row>
      </Demo>
      <Demo
        title={['SearchField', 'SearchField']}
        caption={[
          '输入法组合中的文字保持可见，组合结束后才更新结果；decoration 由调用方提供图标与清除按钮。',
          'IME composition stays visible and results update on commit; decoration icons and the clear button come from the caller.',
        ]}
      >
        <Row>
          <SearchField
            aria-label={text('搜索')}
            value={query}
            onChange={setQuery}
            placeholder={text('搜索人物与房间', 'Search people and rooms')}
          />
          <SearchField
            aria-label={text('带图标搜索')}
            value={filtered}
            onChange={setFiltered}
            placeholder={text('筛选日志', 'Filter logs')}
            decoration={{
              className: 'demo-search',
              icon: <Search size={14} aria-hidden="true" />,
              clear: {
                label: text('清除筛选'),
                title: text('清除筛选'),
                className: 'demo-search-clear',
                icon: <X size={12} aria-hidden="true" />,
              },
            }}
          />
        </Row>
      </Demo>
    </>
  );
}
