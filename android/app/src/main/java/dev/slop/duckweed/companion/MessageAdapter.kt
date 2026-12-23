package dev.slop.duckweed.companion

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.RecyclerView
import androidx.recyclerview.widget.DiffUtil
import io.noties.markwon.Markwon

class MessageAdapter(
    private val onOpen: (CompletionRecord) -> Unit,
) : RecyclerView.Adapter<MessageAdapter.Holder>() {
    private var messages: List<CompletionRecord> = emptyList()
    private var markdown: Markwon? = null

    fun submit(next: List<CompletionRecord>) {
        if (next == messages) return
        val previous = messages
        val diff = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
            override fun getOldListSize(): Int = previous.size
            override fun getNewListSize(): Int = next.size
            override fun areItemsTheSame(oldItemPosition: Int, newItemPosition: Int): Boolean =
                previous[oldItemPosition].id == next[newItemPosition].id
            override fun areContentsTheSame(oldItemPosition: Int, newItemPosition: Int): Boolean =
                previous[oldItemPosition] == next[newItemPosition]
        })
        messages = next
        diff.dispatchUpdatesTo(this)
    }

    fun markRead(messageId: String, at: Long = System.currentTimeMillis()) {
        val index = messages.indexOfFirst { it.id == messageId }
        if (index < 0 || messages[index].readAt != null) return
        messages = messages.toMutableList().also { it[index] = it[index].copy(readAt = at) }
        notifyItemChanged(index)
    }

    fun markConversationRead(pairId: String, terminalId: String, at: Long = System.currentTimeMillis()) {
        val changed = mutableListOf<Int>()
        messages = messages.mapIndexed { index, message ->
            if (
                message.pairId == pairId && message.terminalId == terminalId && message.readAt == null
            ) {
                changed += index
                message.copy(readAt = at)
            } else {
                message
            }
        }
        changed.forEach(::notifyItemChanged)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder {
        val view = LayoutInflater.from(parent.context).inflate(R.layout.item_message, parent, false)
        val renderer = markdown ?: Markwon.create(parent.context).also { markdown = it }
        return Holder(view, renderer)
    }

    override fun getItemCount(): Int = messages.size

    override fun onBindViewHolder(holder: Holder, position: Int) {
        val message = messages[position]
        val context = holder.itemView.context
        val attention = message.kind == "attention"
        val mark = Glyphs.agent(message.agent)
        holder.agent.setImageResource(mark ?: R.drawable.ic_terminal)
        holder.agent.imageTintList = if (mark != null) null
            else ContextCompat.getColorStateList(context, R.color.duckweed_text_dim)
        holder.project.text = message.project
        holder.project.setTextColor(ContextCompat.getColor(context, when {
            attention -> R.color.duckweed_attention
            message.readAt == null -> R.color.duckweed_unread
            else -> R.color.duckweed_text
        }))
        holder.time.text = shortAge(message.sentAt)
        holder.markdown.setMarkdown(
            holder.response,
            message.response
                ?: if (attention) "Needs you" else "Finished",
        )
        holder.itemView.setOnClickListener { onOpen(message) }
        holder.itemView.contentDescription = buildString {
            if (message.readAt == null) append("Unread response. ")
            if (attention) append("Needs attention. ")
            append("${message.agent}, ${message.project}")
        }
    }

    class Holder(view: View, val markdown: Markwon) : RecyclerView.ViewHolder(view) {
        val agent: ImageView = view.findViewById(R.id.message_agent)
        val project: TextView = view.findViewById(R.id.message_project)
        val time: TextView = view.findViewById(R.id.message_time)
        val response: TextView = view.findViewById(R.id.message_response)
    }
}
