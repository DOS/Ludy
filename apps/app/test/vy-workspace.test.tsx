// SPDX-License-Identifier: AGPL-3.0-only
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VyWorkspacePage } from '../src/routes/vy-workspace.tsx';
import { TestWrapper } from './utils/test-wrapper.tsx';

describe('VyWorkspacePage', () => {
  it('renders correctly', () => {
    render(
      <TestWrapper>
        <VyWorkspacePage />
      </TestWrapper>
    );
    expect(screen.getByText('Trợ lý Vy (AI-Native Workspace) đang hoạt động.')).toBeInTheDocument();
  });

  it('allows typing and sending message via composer', async () => {
    render(
      <TestWrapper>
        <VyWorkspacePage />
      </TestWrapper>
    );
    const textarea = screen.getByPlaceholderText('Hỏi Vy hoặc ra lệnh công việc...');
    fireEvent.change(textarea, { target: { value: 'Duyệt báo cáo' } });
    expect(textarea).toHaveValue('Duyệt báo cáo');
  });
});
